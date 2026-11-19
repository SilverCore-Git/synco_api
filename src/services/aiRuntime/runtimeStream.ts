import type { IncomingMessage, Server as HttpServer } from 'http';
import type { Server as HttpsServer } from 'https';
import type { Duplex } from 'stream';
import { LRUCache } from 'lru-cache';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { RUNTIME_CHANNEL_ERROR_STATUS, type RuntimeChannelErrorCode } from './runtimeAuthContract.js';
import { defaultRuntimeChannelAuth, type RuntimeChannelAuth } from './runtimeAuth.js';
import { aiRuntimeConfig, isAiRuntimeEnabled } from './runtimeConfig.js';
import { socketRuntimeEvents, type RuntimeEventEmitter } from './runtimeEvents.js';
import { prismaRuntimeStore, type RuntimeStore } from './runtimeStore.js';
import { clientAddressBehindProxies, trustProxyHopsFromEnv } from './runtimeHttpPolicy.js';
import { ipKeyGenerator } from 'express-rate-limit';
import { RUNTIME_STREAM_PROTOCOL_VERSION, type RuntimeStreamEvent } from './runtimeStreamEvents.js';

/**
 * Flux de notifications API → runtime (synco_ai_runtime/docs/plan/04-canal-interne.md §6).
 *
 * PROPRIÉTÉ : L02. Noms et signatures de `attachRuntimeStream`, `notifyRuntime`, `isRuntimeOnline`
 * gelés (index.ts et L03).
 *
 * - `GET /api/runtime/v1/stream` + `Upgrade: websocket`, signé comme un GET de corps vide (04 §2) :
 *   même vérification que le canal HTTP (`authenticate`). Refus : la poignée de main aboutit puis la
 *   connexion est fermée avec le code 4000 + statut HTTP du code machine, raison = code
 *   (4401 `rt_sig_invalid`, 4404 `rt_unknown`, 4403 `ai_disabled`, 4429 `rt_rate_limited`,
 *   4503 `runtime_disabled`) — même convention que le WebSocket client (05 §7).
 * - Une connexion par runtime : une nouvelle ferme la précédente (4409 `replaced`).
 * - API → runtime : `hello` à l'ouverture, `ping` toutes les 25 s ; sans `pong` en 60 s → fermeture
 *   (4408 `pong_timeout`). Statut du runtime, module IA et bannissement relus à chaque ping (désappairé →
 *   4401 `rt_revoked` ; module IA coupé ou org bannie → 4403 `ai_disabled`).
 * - Runtime → API : uniquement `pong` et `presence` (≤ 1 / 30 s, sinon ignorée) ; toute autre trame,
 *   binaire ou illisible ferme la connexion (1008 `invalid_frame`). Trames ≤ 4 Kio.
 * - Présence : « en ligne » tant que la connexion est ouverte ; `lastSeenAt` à l'ouverture, au plus
 *   une fois par minute sur `pong`, et à la fermeture ; évènement socket `ai:runtime-changed`.
 * Limite (comme le cache de nonces) : présence propre à l'instance ; un déploiement multi-instance
 * devra la partager.
 * Journaux : jamais de trame ni d'en-tête ; seulement runtimeId et codes.
 */

export type RuntimeStreamEventType = RuntimeStreamEvent['type'];

export const RUNTIME_STREAM_PATH = '/api/runtime/v1/stream';

export interface RuntimeStreamDeps {
    auth: Pick<RuntimeChannelAuth, 'authenticate'>;
    isEnabled: () => boolean;
    store: Pick<RuntimeStore, 'findRuntime' | 'findOrgAiState' | 'touchLastSeen'>;
    events: Pick<RuntimeEventEmitter, 'runtimeChanged'>;
    pingIntervalMs: number;
    pongTimeoutMs: number;
    presenceMinIntervalMs: number;
    /** Échecs de mise à niveau tolérés par adresse client et par minute. */
    upgradeFailuresPerMinute: number;
    /** Sauts de proxy de confiance (TRUST_PROXY_HOPS), comme Express : l'adresse du client, pas celle du proxy. */
    trustProxyHops: number;
}

export interface RuntimePresence {
    online: boolean;
    connectedAt: number | null;
    /** Dernier `presence.workers` reçu. */
    workers: number | null;
}

interface Connection {
    ws: WebSocket;
    orgId: string;
    connectedAt: number;
    lastPong: number;
    lastSeenWrite: number;
    lastPresence: number;
    workers: number | null;
    timer: NodeJS.Timeout;
}

export interface RuntimeStreamHub {
    attach(server: HttpServer | HttpsServer): void;
    notify(runtimeId: string, event: RuntimeStreamEvent): boolean;
    isOnline(runtimeId: string): boolean;
    presence(runtimeId: string): RuntimePresence;
    /** Ferme la connexion d'un runtime (désappairage), après une éventuelle dernière trame. */
    disconnect(runtimeId: string, code: number, reason: string): void;
    close(): void;
}

/** Mise à niveau hors du flux et sans autre gestionnaire : on ferme (sous Node, avec une réponse 404). */
function rejectForeign(socket: Duplex): void {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    setTimeout(() => socket.destroy(), 1000).unref?.();
}

export function createRuntimeStreamHub(overrides: Partial<RuntimeStreamDeps> = {}): RuntimeStreamHub {
    const deps: RuntimeStreamDeps = {
        auth: defaultRuntimeChannelAuth,
        isEnabled: isAiRuntimeEnabled,
        store: prismaRuntimeStore,
        events: socketRuntimeEvents,
        pingIntervalMs: 25_000,
        pongTimeoutMs: 60_000,
        presenceMinIntervalMs: 30_000,
        upgradeFailuresPerMinute: 30,
        trustProxyHops: trustProxyHopsFromEnv(),
        ...overrides,
    };
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    const connections = new Map<string, Connection>();
    const failures = new LRUCache<string, { count: number; resetAt: number }>({ max: 50_000, ttl: 60_000 });

    const touch = (runtimeId: string) => {
        deps.store.touchLastSeen(runtimeId).catch(() => undefined);
    };

    function send(ws: WebSocket, event: RuntimeStreamEvent): boolean {
        if (ws.readyState !== ws.OPEN) return false;
        try {
            ws.send(JSON.stringify({ v: RUNTIME_STREAM_PROTOCOL_VERSION, ...event }));
            return true;
        } catch {
            return false;
        }
    }

    function onMessage(runtimeId: string, conn: Connection, data: RawData, isBinary: boolean): void {
        let frame: unknown;
        try {
            frame = isBinary ? undefined : JSON.parse(data.toString());
        } catch {
            frame = undefined;
        }
        const f = frame && typeof frame === 'object' && !Array.isArray(frame) ? (frame as Record<string, unknown>) : null;
        const now = Date.now();
        if (f?.v === 1 && f.type === 'pong' && Object.keys(f).length === 2) {
            conn.lastPong = now;
            if (now - conn.lastSeenWrite >= 60_000) {
                conn.lastSeenWrite = now;
                touch(runtimeId);
            }
            return;
        }
        if (f?.v === 1 && f.type === 'presence' && Object.keys(f).length === 3 && typeof f.workers === 'number'
            && Number.isSafeInteger(f.workers) && f.workers >= 0 && f.workers <= 100_000) {
            if (now - conn.lastPresence >= deps.presenceMinIntervalMs) {
                conn.lastPresence = now;
                conn.workers = f.workers;
            }
            return;
        }
        conn.ws.close(1008, 'invalid_frame');
    }

    function register(runtimeId: string, orgId: string, ws: WebSocket): void {
        const previous = connections.get(runtimeId);
        const now = Date.now();
        const conn: Connection = {
            ws, orgId, connectedAt: now, lastPong: now, lastSeenWrite: now, lastPresence: 0, workers: null,
            timer: setInterval(() => {
                if (Date.now() - conn.lastPong > deps.pongTimeoutMs) {
                    ws.close(4408, 'pong_timeout');
                    return;
                }
                // Statut du runtime, module IA et bannissement de l'org revérifiés à chaque ping (04 §1).
                Promise.all([deps.store.findRuntime(runtimeId), deps.store.findOrgAiState(orgId)]).then(([r, org]) => {
                    if (!r || r.status !== 'active' || r.orgId !== orgId) ws.close(4401, 'rt_revoked');
                    else if (!org || !org.aiEnabled || org.banned) ws.close(4403, 'ai_disabled');
                    else send(ws, { type: 'ping' });
                }).catch(() => undefined);
            }, deps.pingIntervalMs),
        };
        conn.timer.unref?.();
        connections.set(runtimeId, conn);
        if (previous) {
            clearInterval(previous.timer);
            previous.ws.close(4409, 'replaced');
        }
        ws.on('message', (data, isBinary) => onMessage(runtimeId, conn, data, isBinary));
        ws.on('close', () => {
            clearInterval(conn.timer);
            if (connections.get(runtimeId) !== conn) return; // remplacée : le runtime reste en ligne
            connections.delete(runtimeId);
            touch(runtimeId);
            deps.events.runtimeChanged({ orgId, runtimeId, change: 'presence', online: false });
        });
        ws.on('error', () => undefined);
        touch(runtimeId);
        send(ws, { type: 'hello', orgId, serverTime: Math.floor(now / 1000) });
        if (!previous) deps.events.runtimeChanged({ orgId, runtimeId, change: 'presence', online: true });
    }

    async function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, server: HttpServer | HttpsServer): Promise<void> {
        const url = req.url ?? '';
        const pathname = url.split('?')[0];
        if (pathname !== RUNTIME_STREAM_PATH) {
            // Aucun autre gestionnaire de mise à niveau : on ne laisse pas la socket pendre.
            if (server.listenerCount('upgrade') <= 1) rejectForeign(socket);
            return;
        }
        socket.on('error', () => undefined);
        // Refus du flux : après la poignée de main, fermeture 4000 + statut HTTP, raison = code machine
        // (4401 rt_sig_invalid…). Sous Bun, une réponse HTTP écrite sur la socket d'une mise à niveau
        // n'est jamais acheminée : le runtime ne verrait qu'une coupure sans cause.
        const refuse = (code: RuntimeChannelErrorCode) => {
            wss.handleUpgrade(req, socket, head, (ws) => {
                ws.on('error', () => undefined);
                ws.close(4000 + RUNTIME_CHANNEL_ERROR_STATUS[code], code);
            });
        };
        if (!deps.isEnabled()) {
            refuse('runtime_disabled');
            return;
        }
        // Derrière le proxy obligatoire, l'adresse de la socket est celle du proxy : la compter ferait
        // couper le flux de TOUS les runtimes par 30 mises à niveau mal signées.
        const client = clientAddressBehindProxies(req.socket.remoteAddress, req.headers['x-forwarded-for'], deps.trustProxyHops);
        const addr = client === 'unknown' ? client : ipKeyGenerator(client);
        const now = Date.now();
        const f = failures.get(addr);
        if (f && f.resetAt > now && f.count >= deps.upgradeFailuresPerMinute) {
            refuse('rt_rate_limited');
            return;
        }
        const outcome = await deps.auth.authenticate({ method: req.method ?? 'GET', path: url, headers: req.headers, body: Buffer.alloc(0) });
        if (!outcome.ok || (req.method ?? '').toUpperCase() !== 'GET') {
            const cur = failures.get(addr);
            if (!cur || cur.resetAt <= now) failures.set(addr, { count: 1, resetAt: now + 60_000 });
            else cur.count++;
            refuse(outcome.ok ? 'invalid_body' : outcome.code);
            return;
        }
        const { runtimeId, orgId } = outcome.context;
        wss.handleUpgrade(req, socket, head, (ws) => register(runtimeId, orgId, ws));
    }

    return {
        attach(server) {
            // Validation explicite de AI_TICKET_* au démarrage (erreur visible plutôt qu'un 500 plus tard).
            aiRuntimeConfig();
            server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
                onUpgrade(req, socket, head, server).catch(() => socket.destroy());
            });
        },
        notify(runtimeId, event) {
            const conn = connections.get(runtimeId);
            return conn ? send(conn.ws, event) : false;
        },
        isOnline(runtimeId) {
            const conn = connections.get(runtimeId);
            return !!conn && conn.ws.readyState === conn.ws.OPEN;
        },
        presence(runtimeId) {
            const conn = connections.get(runtimeId);
            if (!conn || conn.ws.readyState !== conn.ws.OPEN) return { online: false, connectedAt: null, workers: null };
            return { online: true, connectedAt: conn.connectedAt, workers: conn.workers };
        },
        disconnect(runtimeId, code, reason) {
            connections.get(runtimeId)?.ws.close(code, reason);
        },
        close() {
            for (const conn of connections.values()) {
                clearInterval(conn.timer);
                conn.ws.terminate();
            }
            connections.clear();
            wss.close();
        },
    };
}

const defaultHub = createRuntimeStreamHub();

/** Attache la mise à niveau `GET /api/runtime/v1/stream` au serveur HTTP(S) de l'API. Appelé une fois par index.ts. */
export function attachRuntimeStream(server: HttpServer | HttpsServer): void {
    defaultHub.attach(server);
}

/**
 * Envoie une notification au runtime s'il est connecté. Renvoie `true` si la trame a été écrite
 * sur une connexion ouverte. Jamais bloquant, jamais d'exception : une notification n'est qu'un
 * réveil (le runtime relit l'état à la reconnexion, 04 §6).
 */
export function notifyRuntime(runtimeId: string, event: RuntimeStreamEvent): boolean {
    return defaultHub.notify(runtimeId, event);
}

/** Le runtime a-t-il une connexion de flux ouverte sur cette instance ? (présence, `online`). */
export function isRuntimeOnline(runtimeId: string): boolean {
    return defaultHub.isOnline(runtimeId);
}

/** Présence détaillée (écran de l'org) : en ligne, depuis quand, workers annoncés. */
export function getRuntimePresence(runtimeId: string): RuntimePresence {
    return defaultHub.presence(runtimeId);
}

/** Désappairage : dernière trame `runtime.unpaired`, puis fermeture (4401). */
export function disconnectUnpairedRuntime(runtimeId: string): void {
    defaultHub.notify(runtimeId, { type: 'runtime.unpaired' });
    defaultHub.disconnect(runtimeId, 4401, 'rt_revoked');
}
