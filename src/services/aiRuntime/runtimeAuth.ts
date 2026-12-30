import type { IncomingMessage } from 'http';
import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { LRUCache } from 'lru-cache';
import {
    RUNTIME_BODY_LIMIT_BYTES,
    RUNTIME_PLAN_BODY_LIMIT_BYTES,
    RUNTIME_TRANSCRIPT_BODY_LIMIT_BYTES,
    sendRuntimeError,
    type RuntimeChannelErrorCode,
    type RuntimeRequestContext,
    type SessionAuthorizationContext,
} from './runtimeAuthContract.js';
import { isAiRuntimeEnabled } from './runtimeConfig.js';
import { isRuntimeAllowedForUser, readOrgRuntimePolicy } from './runtimePolicy.js';
import { prismaAutonomyCheck, prismaRuntimeModeCheck, type RuntimeModeCheck } from './featurePolicy.js';
import {
    isWithinClockWindow,
    parseSignatureHeaders,
    RuntimeNonceCache,
    verifyRuntimeRequestSignature,
    type ParsedSignatureHeaders,
    type RawHeaders,
} from './runtimeRequestSigning.js';
import { prismaRuntimeStore, type RuntimeAuthRow, type RuntimeStore } from './runtimeStore.js';

/**
 * Middlewares d'authentification du canal interne runtime → API
 * (synco_ai_runtime/docs/plan/04-canal-interne.md §2-§3).
 *
 * PROPRIÉTÉ : L02. Les NOMS et SIGNATURES exportés (`requireRuntimeSignature`,
 * `requireSessionAuthorization`, `runtimeChannelGuards`) et la réexportation du contrat sont gelés
 * (socle L02/L03) : L03 les consomme tels quels.
 *
 * Tout est construit par `createRuntimeChannelAuth(deps)` ; les exports par défaut utilisent la base
 * (Prisma) et la configuration AI_TICKET_*. Sans configuration, le canal est FERMÉ :
 * `503 runtime_disabled` (vibe/features/SYNCOAI_REFONTE_FEATURE.md §2).
 */

export * from './runtimeAuthContract.js';

export interface RuntimeChannelAuthDeps {
    store: RuntimeStore;
    /** Module runtime configuré (AI_TICKET_*). */
    isEnabled: () => boolean;
    /** Secondes Unix. */
    now: () => number;
    nonceCache: RuntimeNonceCache;
    /** Échecs d'authentification tolérés par IP et par minute avant `429 rt_rate_limited`. */
    ipFailuresPerMinute: number;
    /** Débit par runtime (09 §4) : 50 / s, rafale 200. */
    runtimeRatePerSec: number;
    runtimeBurst: number;
    /** Lectures de corps simultanées par IP AVANT vérification de la signature (au-delà : 429). */
    maxConcurrentBodyReadsPerIp: number;
    /** Durée maximale de lecture d'un corps (au-delà : 400 invalid_body, connexion fermée). */
    bodyReadTimeoutMs: number;
    /**
     * Politique d'org du mode autonome (12 §11.2, second verrou 12 §10.4) : « autorisé ET activé ». Branchement de L03h ;
     * absent, REFUSE (défaut `none`, PC39) : aucune délégation `auto` n'est utilisable avant lui.
     */
    isAutonomyPermitted?: (orgId: string, userId: string) => Promise<boolean>;
    /**
     * Mode runtime autorisé pour l'utilisateur (politique `runtime_mode`, 12 §11.2). Absent : lecture de
     * `aiConfig.runtime` seule (`isRuntimeAllowedForUser`), comme avant L03h.
     */
    isRuntimeModeAllowed?: RuntimeModeCheck;
}

/** Résultat des étapes 1 à 3 (sans le corps). */
export type RuntimePreAuthOutcome =
    | { ok: true; headers: ParsedSignatureHeaders; runtime: RuntimeAuthRow }
    | { ok: false; code: RuntimeChannelErrorCode };

export type RuntimeAuthOutcome =
    /** `session` : présent si la requête portait `x-synco-auth` (étape 6, second verrou déjà appliqué). */
    | { ok: true; context: RuntimeRequestContext; session?: SessionAuthorizationContext }
    | { ok: false; code: RuntimeChannelErrorCode };

export interface RuntimeRequestInput {
    method: string;
    /** Chemin + requête tels qu'envoyés (`req.originalUrl` / `req.url` d'une mise à niveau). */
    path: string;
    headers: RawHeaders;
    body: Buffer;
}

export interface RuntimeChannelAuth {
    /** Étapes 1 à 5 de 04 §2.3, puis module IA / org bannie (04 §1). Utilisé aussi par la mise à niveau WebSocket. */
    authenticate(input: RuntimeRequestInput): Promise<RuntimeAuthOutcome>;
    requireRuntimeSignature: RequestHandler;
    requireSessionAuthorization: RequestHandler;
    ipFailureLimiter: RequestHandler;
    guards: RequestHandler[];
}

/** Statuts qui comptent comme un échec d'authentification (limiteur par IP, avant signature). */
const AUTH_FAILURE_CODES: ReadonlySet<RuntimeChannelErrorCode> = new Set(['rt_sig_missing', 'rt_clock_skew', 'rt_unknown', 'rt_revoked', 'rt_sig_invalid', 'rt_replay', 'invalid_body']);

const TRANSCRIPT_PATH = /^\/api\/runtime\/v1\/conversations\/[^/?]+\/transcript(?:\?|$)/;
const PLAN_CREATE_PATH = /^\/api\/runtime\/v1\/conversations\/[^/?]+\/(?:plans|artifacts)(?:\?|$)/;

/** Plafond de corps de la route (04 §1) : 8 Mio pour PUT …/transcript, 1 Mio pour POST …/plans (PC61) et POST …/artifacts (13 §4.2), 256 Kio ailleurs. */
export function runtimeBodyLimit(method: string, path: string): number {
    const m = method.toUpperCase();
    if (m === 'PUT' && TRANSCRIPT_PATH.test(path)) return RUNTIME_TRANSCRIPT_BODY_LIMIT_BYTES;
    if (m === 'POST' && PLAN_CREATE_PATH.test(path)) return RUNTIME_PLAN_BODY_LIMIT_BYTES;
    return RUNTIME_BODY_LIMIT_BYTES;
}

/** Lit le corps brut, borné en taille et en durée. null si trop gros ou trop lent (lecture abandonnée). */
export function readRawBody(req: IncomingMessage, limit: number, timeoutMs = 30_000): Promise<Buffer | null> {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const timer = setTimeout(() => {
            if (!done) {
                done = true;
                req.pause();
                resolve(null);
            }
        }, timeoutMs);
        timer.unref?.();
        const finish = () => clearTimeout(timer);
        req.on('close', finish);
        req.on('data', (chunk: Buffer) => {
            if (done) return;
            size += chunk.length;
            if (size > limit) {
                done = true;
                req.pause();
                resolve(null);
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            finish();
            if (!done) {
                done = true;
                resolve(Buffer.concat(chunks));
            }
        });
        req.on('error', (e) => {
            if (!done) {
                done = true;
                reject(e);
            }
        });
    });
}

/** Noms de paramètre qui désigneraient une conversation sans s'appeler `sessionId` : erreur de montage. */
const SESSION_PARAM_ALIASES = ['id', 'session', 'conversation', 'conversationId', 'convId', 'conv', 'sid'];
const CONVERSATION_PATH = /\/api\/runtime\/v1\/conversations\/[^/?]+/i;

/**
 * Conversation désignée par la route (relecture M2). RÈGLE pour les routes S+A : l'identifiant de
 * session ne se lit QUE dans `getSessionAuthorization(req).sessionId` ; le paramètre de chemin, s'il
 * existe, s'appelle `:sessionId` et doit être celui de l'autorisation. Renvoie l'identifiant du
 * chemin, undefined si la route n'en porte pas (tickets/llm, e2ee/…), ou 'invalid' si la route a un
 * paramètre de session sous un autre nom, ou un chemin /conversations/<x> sans `:sessionId`.
 */
export function routeSessionScope(params: Record<string, string | string[] | undefined>, originalUrl: string): string | undefined | 'invalid' {
    if (SESSION_PARAM_ALIASES.some(name => name in params)) return 'invalid';
    const sessionId = params.sessionId;
    if (sessionId !== undefined) return typeof sessionId === 'string' ? sessionId : 'invalid';
    return CONVERSATION_PATH.test(originalUrl) ? 'invalid' : undefined;
}

const clientIpKey = (req: Request): string => (req.ip ? ipKeyGenerator(req.ip) : 'unknown');

export function createRuntimeChannelAuth(overrides: Partial<RuntimeChannelAuthDeps> = {}): RuntimeChannelAuth {
    const deps: RuntimeChannelAuthDeps = {
        store: prismaRuntimeStore,
        isEnabled: isAiRuntimeEnabled,
        now: () => Math.floor(Date.now() / 1000),
        nonceCache: new RuntimeNonceCache(),
        ipFailuresPerMinute: 60,
        runtimeRatePerSec: 50,
        runtimeBurst: 200,
        maxConcurrentBodyReadsPerIp: 8,
        bodyReadTimeoutMs: 30_000,
        ...overrides,
    };

    // Débit par runtime authentifié (09 §4) : seau à jetons, consulté APRÈS la signature et AVANT
    // l'insertion du nonce (une requête refusée pour débit n'occupe pas l'ensemble anti-rejeu).
    const buckets = new LRUCache<string, { tokens: number; at: number }>({ max: 10_000, ttl: 10 * 60_000 });
    const takeToken = (runtimeId: string): boolean => {
        const t = Date.now();
        const b = buckets.get(runtimeId) ?? { tokens: deps.runtimeBurst, at: t };
        b.tokens = Math.min(deps.runtimeBurst, b.tokens + ((t - b.at) / 1000) * deps.runtimeRatePerSec);
        b.at = t;
        const ok = b.tokens >= 1;
        if (ok) b.tokens -= 1;
        buckets.set(runtimeId, b);
        return ok;
    };

    /** Étapes 1 à 3, SANS lire le corps : en-têtes, horloge, runtime actif (lecture en cache). */
    async function preAuthenticate(headers: RawHeaders): Promise<RuntimePreAuthOutcome> {
        // 1. En-têtes présents et bien formés.
        const h = parseSignatureHeaders(headers);
        if (!h) return { ok: false, code: 'rt_sig_missing' };
        // 2. Fenêtre d'horloge ±60 s.
        if (!isWithinClockWindow(h.timestamp, deps.now())) return { ok: false, code: 'rt_clock_skew' };
        // 3. Runtime connu et actif.
        const runtime = await deps.store.findRuntime(h.runtimeId);
        if (!runtime) return { ok: false, code: 'rt_unknown' };
        if (runtime.status !== 'active') return { ok: false, code: 'rt_revoked' };
        return { ok: true, headers: h, runtime };
    }

    async function authenticate(input: RuntimeRequestInput): Promise<RuntimeAuthOutcome> {
        const pre = await preAuthenticate(input.headers);
        return pre.ok ? completeAuthentication(pre, input) : pre;
    }

    /** Étapes 4 à 5 puis module IA, une fois le corps lu. */
    async function completeAuthentication(pre: Extract<RuntimePreAuthOutcome, { ok: true }>, input: RuntimeRequestInput): Promise<RuntimeAuthOutcome> {
        const { headers: h, runtime } = pre;
        // 4. Signature Ed25519 avec la clé enregistrée à l'appairage.
        const fields = { method: input.method, path: input.path, timestamp: h.timestamp, nonce: h.nonce, runtimeId: h.runtimeId, authId: h.authId, body: input.body };
        if (!verifyRuntimeRequestSignature(fields, h.signature, runtime.sigPublicKey)) return { ok: false, code: 'rt_sig_invalid' };
        // Débit du runtime (09 §4), avant de consommer une place dans l'ensemble anti-rejeu.
        if (!takeToken(runtime.id)) return { ok: false, code: 'rt_rate_limited' };
        // 5. Anti-rejeu : APRÈS la signature (un tiers ne peut pas « brûler » un nonce légitime),
        // ensemble propre au runtime, jamais d'éviction d'un nonce valide : plein → refus.
        const nonce = deps.nonceCache.checkAndInsert(runtime.id, h.nonce, deps.now());
        if (nonce === 'replay') return { ok: false, code: 'rt_replay' };
        if (nonce === 'full') return { ok: false, code: 'rt_rate_limited' };
        // 04 §1 : module IA actif, org non bannie.
        const org = await deps.store.findOrgAiState(runtime.orgId);
        if (!org || !org.aiEnabled || org.banned) return { ok: false, code: 'ai_disabled' };

        let body: unknown;
        if (input.body.length > 0) {
            try {
                body = JSON.parse(input.body.toString('utf8'));
            } catch {
                return { ok: false, code: 'invalid_body' };
            }
        }
        const context: RuntimeRequestContext = { runtimeId: runtime.id, orgId: runtime.orgId, bodyBytes: input.body, body };
        // 6. `x-synco-auth` présent (sur N'IMPORTE quelle route, « S » comprise) : second verrou de 04 §3.2,
        // jamais ignoré. Le contrôle du `:sessionId` de la route est fait par requireSessionAuthorization.
        if (h.authId !== undefined) {
            const session = await checkSessionAuthorization(deps, context, h.authId, undefined);
            if (!session.ok) return session;
            return { ok: true, context, session: session.context };
        }
        return { ok: true, context };
    }

    const bodyReads = new Map<string, number>();

    const requireRuntimeSignature: RequestHandler = async (req, res, next) => {
        try {
            if (!deps.isEnabled()) {
                sendRuntimeError(res, 'runtime_disabled');
                return;
            }
            // Étapes 1 à 3 AVANT de lire le moindre octet du corps (jusqu'à 8 Mio).
            const pre = await preAuthenticate(req.headers);
            if (!pre.ok) {
                res.setHeader('Connection', 'close');
                sendRuntimeError(res, pre.code);
                return;
            }
            // Lectures de corps encore non authentifiées : plafond de lectures simultanées par IP (des
            // requêtes lentes en parallèle ne sont comptées comme échecs qu'à leur fin) et durée bornée.
            const ipKey = clientIpKey(req);
            const inflight = bodyReads.get(ipKey) ?? 0;
            if (inflight >= deps.maxConcurrentBodyReadsPerIp) {
                res.setHeader('Connection', 'close');
                sendRuntimeError(res, 'rt_rate_limited');
                return;
            }
            bodyReads.set(ipKey, inflight + 1);
            const path = req.originalUrl;
            let raw: Buffer | null;
            try {
                raw = await readRawBody(req, runtimeBodyLimit(req.method, path), deps.bodyReadTimeoutMs);
            } finally {
                const n = (bodyReads.get(ipKey) ?? 1) - 1;
                if (n <= 0) bodyReads.delete(ipKey);
                else bodyReads.set(ipKey, n);
            }
            if (!raw) {
                res.setHeader('Connection', 'close');
                sendRuntimeError(res, 'invalid_body');
                return;
            }
            const outcome = await completeAuthentication(pre, { method: req.method, path, headers: req.headers, body: raw });
            if (!outcome.ok) {
                sendRuntimeError(res, outcome.code);
                return;
            }
            req.runtime = outcome.context;
            if (outcome.session) req.runtimeSession = outcome.session;
            next();
        } catch (e) {
            next(e);
        }
    };

    const requireSessionAuthorization: RequestHandler = async (req, res, next) => {
        try {
            const runtime = req.runtime;
            if (!runtime) {
                // Monté sans requireRuntimeSignature : erreur de montage, on refuse (fermé par défaut).
                sendRuntimeError(res, deps.isEnabled() ? 'auth_invalid' : 'runtime_disabled');
                return;
            }
            // Le second verrou a été appliqué par requireRuntimeSignature (étape 6) si x-synco-auth était
            // présent ; sans lui, une route S+A est refusée.
            const session = req.runtimeSession;
            if (!session) {
                sendRuntimeError(res, 'auth_invalid');
                return;
            }
            const scope = routeSessionScope(req.params, req.originalUrl);
            if (scope === 'invalid' || (scope !== undefined && scope !== session.sessionId)) {
                sendRuntimeError(res, 'out_of_scope');
                return;
            }
            next();
        } catch (e) {
            next(e);
        }
    };

    // Échecs d'authentification par IP, AVANT la vérification : borne le coût des requêtes forgées.
    const ipFailures = new LRUCache<string, { count: number; resetAt: number }>({ max: 50_000, ttl: 60_000 });
    const ipFailureLimiter: RequestHandler = (req, res, next) => {
        const key = clientIpKey(req);
        const nowMs = Date.now();
        const entry = ipFailures.get(key);
        if (entry && entry.resetAt > nowMs && entry.count >= deps.ipFailuresPerMinute) {
            res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - nowMs) / 1000)));
            sendRuntimeError(res, 'rt_rate_limited');
            return;
        }
        res.on('finish', () => {
            if (req.runtime) return;
            const code = res.locals.runtimeErrorCode as RuntimeChannelErrorCode | undefined;
            if (!code || !AUTH_FAILURE_CODES.has(code)) return;
            const t = Date.now();
            const cur = ipFailures.get(key);
            if (!cur || cur.resetAt <= t) ipFailures.set(key, { count: 1, resetAt: t + 60_000 });
            else cur.count++;
        });
        // Mémorise le code d'erreur envoyé (le corps n'est pas relu après coup).
        const json = res.json.bind(res);
        res.json = (payload: unknown) => {
            if (payload && typeof payload === 'object' && 'error' in payload) {
                res.locals.runtimeErrorCode = (payload as { error: unknown }).error;
            }
            return json(payload);
        };
        next();
    };

    return {
        authenticate,
        requireRuntimeSignature,
        requireSessionAuthorization,
        ipFailureLimiter,
        guards: [ipFailureLimiter, requireRuntimeSignature],
    };
}

/**
 * Second verrou (04 §3.2), dans l'ordre de la spec, AVANT toute lecture de données. Exporté pour
 * le flux et pour les tests.
 */
export async function checkSessionAuthorization(
    deps: Pick<RuntimeChannelAuthDeps, 'store' | 'now' | 'isAutonomyPermitted' | 'isRuntimeModeAllowed'>,
    runtime: Pick<RuntimeRequestContext, 'runtimeId' | 'orgId'>,
    authId: string,
    routeSessionId: string | undefined,
): Promise<{ ok: true; context: SessionAuthorizationContext } | { ok: false; code: RuntimeChannelErrorCode }> {
    const fail = (code: RuntimeChannelErrorCode) => ({ ok: false as const, code });
    // `deps.now()` est en secondes entières (tronquées) : l'instant réel est dans
    // [now, now + 1 s[. Les expirations sont comparées à la BORNE HAUTE, pour qu'une autorisation
    // ou une délégation expirée depuis moins d'une seconde soit refusée ici comme par le contrôle
    // métier de L03 (à la milliseconde) — on expire au plus 1 s trop tôt, jamais trop tard (L03b).
    const nowMs = deps.now() * 1000 + 999;

    // 1. Autorisation trouvée, émise pour CE runtime et son org.
    const auth = await deps.store.findAuthorization(authId);
    if (!auth || auth.runtimeId !== runtime.runtimeId || auth.orgId !== runtime.orgId) return fail('auth_invalid');
    // 2. Non révoquée, non expirée.
    if (auth.revokedAt) return fail('auth_revoked');
    if (auth.expiresAt.getTime() <= nowMs) return fail('auth_expired');
    // 3. Délégation active, non expirée, concordante (même utilisateur, org, runtime).
    const delegation = await deps.store.findDelegation(auth.delegationId);
    if (!delegation || delegation.userId !== auth.userId || delegation.orgId !== auth.orgId || delegation.runtimeId !== runtime.runtimeId) {
        return fail('auth_invalid');
    }
    if (delegation.status === 'expired') return fail('delegation_expired');
    if (delegation.status !== 'active') return fail('delegation_revoked');
    if (delegation.expiresAt.getTime() <= nowMs) return fail('delegation_expired');
    // 4. Toujours membre, utilisateur non banni de la plateforme (00 §6 Q17 = C, L03c), org non
    // bannie, politique runtime de l'org.
    const [perm, org, userBanned] = await Promise.all([
        deps.store.getPermission(auth.userId, auth.orgId),
        deps.store.findOrgAiState(auth.orgId),
        deps.store.isUserBanned(auth.userId),
    ]);
    if (!perm || userBanned || !org || org.banned) return fail('auth_invalid');
    const modeAllowed = deps.isRuntimeModeAllowed
        ? await deps.isRuntimeModeAllowed(auth.orgId, auth.userId, org.aiConfig)
        : isRuntimeAllowedForUser(readOrgRuntimePolicy(org.aiConfig), auth.userId);
    if (!modeAllowed) return fail('auth_invalid');
    // 4 bis. Délégation `auto` (mandat v2 ou v3) : la politique de l'org doit encore autoriser ET activer le mode autonome (12 §10.4).
    if ((delegation.mandateVersion ?? 1) >= 2 && delegation.mode === 'auto') {
        if (!deps.isAutonomyPermitted || !(await deps.isAutonomyPermitted(auth.orgId, auth.userId))) return fail('feature_not_allowed');
    }
    // 5. Conversation : propriétaire, org, régime runtime sur CE runtime ; :sessionId de la route.
    if (routeSessionId !== undefined && routeSessionId !== auth.sessionId) return fail('out_of_scope');
    const session = await deps.store.findSession(auth.sessionId);
    if (!session || session.userId !== auth.userId || session.orgId !== auth.orgId || session.regime !== 'runtime' || session.runtimeId !== runtime.runtimeId) {
        return fail('out_of_scope');
    }
    return {
        ok: true,
        context: {
            authId: auth.id,
            userId: auth.userId,
            orgId: auth.orgId,
            sessionId: auth.sessionId,
            runtimeId: runtime.runtimeId,
            delegationId: delegation.id,
            expiresAt: new Date(Math.min(auth.expiresAt.getTime(), delegation.expiresAt.getTime())),
        },
    };
}

// Production : politiques d'org lues en base (L03h, 12 §11.2). Les tests construisent leur propre instance.
const defaultAuth = createRuntimeChannelAuth({ isAutonomyPermitted: prismaAutonomyCheck, isRuntimeModeAllowed: prismaRuntimeModeCheck });

/** Authentification par défaut (Prisma + AI_TICKET_*), partagée avec le flux WebSocket. */
export const defaultRuntimeChannelAuth: RuntimeChannelAuth = defaultAuth;

/**
 * Vérifie la requête signée du runtime (04 §2.3, étapes 1 à 5) puis pose `req.runtime`
 * (`RuntimeRequestContext`). Lit lui-même le corps brut (plafonds `RUNTIME_*_BODY_LIMIT_BYTES`) :
 * aucun analyseur de corps n'est monté avant lui sur `/api/runtime/v1`.
 *
 * Erreurs : `runtime_disabled`, `rt_sig_missing`, `rt_clock_skew`, `rt_unknown`, `rt_revoked`,
 * `rt_sig_invalid`, `rt_replay`, `invalid_body` (corps trop gros ou JSON illisible), `ai_disabled`.
 */
export const requireRuntimeSignature: RequestHandler = defaultAuth.requireRuntimeSignature;

/**
 * Second verrou (04 §3.2) pour les routes S+A : exige `x-synco-auth`, vérifie l'autorisation de
 * session, la délégation active, l'appartenance de l'utilisateur, la politique de l'org et la
 * conversation (régime runtime, signataire) ; si la route porte `:sessionId`, il doit être celui de
 * l'autorisation. Pose `req.runtimeSession` (`SessionAuthorizationContext`). À monter APRÈS
 * `requireRuntimeSignature`, au niveau de la route, avant toute lecture de données.
 *
 * Erreurs : `auth_invalid`, `auth_revoked`, `auth_expired`, `delegation_expired`,
 * `delegation_revoked`, `out_of_scope`.
 */
export const requireSessionAuthorization: RequestHandler = defaultAuth.requireSessionAuthorization;

/**
 * Chaîne montée devant TOUTES les routes de `/api/runtime/v1` (routes/runtimeInternal/index.ts) :
 * limiteur d'échecs par IP (avant signature), puis `requireRuntimeSignature` (signature, débit par
 * runtimeId 50 / s rafale 200 (09 §4), anti-rejeu par runtime, module IA, org bannie).
 */
export const runtimeChannelGuards: RequestHandler[] = defaultAuth.guards;
