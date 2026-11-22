import { createPrivateKey, createPublicKey, randomBytes, type KeyObject } from 'crypto';
import express from 'express';
import type { Server } from 'http';
import type { FakeDb, Row } from './conversationTestkit.js';
import type { ConversationDeps } from './conversationDeps.js';
import type { OrgAiState, RuntimeRecord, RuntimeStore } from './runtimeStore.js';
import { signRuntimeRequest } from './runtimeRequestSigning.js';

/**
 * Outils des tests de bout en bout du canal interne derrière le VRAI second verrou (L03b). Pas un
 * fichier de test.
 *
 * `fakeDbRuntimeStore` expose la base en mémoire de L03 (`FakeDb`) sous l'interface `RuntimeStore`
 * de L02 : le second verrou (`createRuntimeChannelAuth`) et les routes de L03 lisent ainsi
 * EXACTEMENT les mêmes lignes, comme en production où ils lisent la même base Prisma. Seules les
 * lectures du second verrou sont fournies ; appairage et désappairage ne sont pas testés ici.
 */

const str = (v: unknown): string => String(v);
const date = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));

export function fakeDbRuntimeStore(fake: FakeDb, deps: Pick<ConversationDeps, 'getPermission'>): RuntimeStore {
    const find = (model: string, pred: (r: Row) => boolean): Row | undefined => fake.rows(model).find(pred);
    const runtimeOf = (r: Row): RuntimeRecord => ({
        id: str(r.id), orgId: str(r.orgId), status: str(r.status), sigPublicKey: str(r.sigPublicKey ?? ''),
        url: str(r.url ?? 'https://runtime.example.com'), kexPublicKey: '{}', cskPublicKey: '{}', fingerprint: '0'.repeat(64),
        certificate: r.certificate ?? {}, certSerial: Number(r.certSerial ?? 1), pairedById: 'admin', pairedAt: date(r.createdAt),
        registeredAt: null, lastSeenAt: null, softwareVersion: null,
    });
    const authOf = (a: Row) => ({
        id: str(a.id), userId: str(a.userId), orgId: str(a.orgId), sessionId: str(a.sessionId), runtimeId: str(a.runtimeId),
        delegationId: str(a.delegationId), expiresAt: date(a.expiresAt), revokedAt: a.revokedAt ? date(a.revokedAt) : null,
    });
    const unsupported = (): never => {
        throw new Error('fakeDbRuntimeStore : opération non prise en charge');
    };
    return {
        async findRuntime(runtimeId) {
            const r = find('aiRuntime', (x) => x.id === runtimeId);
            return r ? runtimeOf(r) : null;
        },
        async findActiveRuntimeForOrg(orgId) {
            const r = find('aiRuntime', (x) => x.activeOrgId === orgId && x.status === 'active');
            return r ? runtimeOf(r) : null;
        },
        async findOrgAiState(orgId): Promise<OrgAiState | null> {
            const o = find('organization', (x) => x.id === orgId);
            if (!o) return null;
            const features = Array.isArray(o.features) ? (o.features as unknown[]) : [];
            const modules = (o.activeModules ?? {}) as Record<string, unknown>;
            return { aiEnabled: features.includes('ai') && modules.ai === true, banned: !!o.bannedAt, aiConfig: modules.aiConfig };
        },
        async findAuthorization(authId) {
            const a = find('aiSessionAuthorization', (x) => x.id === authId);
            return a ? authOf(a) : null;
        },
        async findActiveAuthorizationForSession(sessionId) {
            const a = find('aiSessionAuthorization', (x) => x.activeSessionId === sessionId);
            return a ? authOf(a) : null;
        },
        async findDelegation(delegationId) {
            const d = find('aiRuntimeDelegation', (x) => x.id === delegationId);
            return d
                ? { id: str(d.id), runtimeId: str(d.runtimeId), orgId: str(d.orgId), userId: str(d.userId), status: str(d.status), expiresAt: date(d.expiresAt), mandateVersion: Number(d.mandateVersion ?? 1), mode: str(d.mode ?? 'plan') }
                : null;
        },
        async findSession(sessionId) {
            const s = find('aiChatSession', (x) => x.id === sessionId);
            return s
                ? { id: str(s.id), userId: str(s.userId), orgId: str(s.orgId), regime: (s.regime as string | null) ?? null, runtimeId: (s.runtimeId as string | null) ?? null }
                : null;
        },
        getPermission: (userId, orgId) => deps.getPermission(userId, { orgId }),
        async isUserBanned(userId) {
            return !!find('user', (u) => u.id === userId)?.bannedAt;
        },
        pairRuntime: unsupported,
        unpairRuntime: unsupported,
        markRegistered: unsupported,
        touchLastSeen: unsupported,
    };
}

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Clé Ed25519 déterministe (graine = octet répété) et sa clé publique b64u (`AiRuntime.sigPublicKey`). */
export function runtimeKey(seedByte: number): { key: KeyObject; publicB64u: string } {
    const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.alloc(32, seedByte)]), format: 'der', type: 'pkcs8' });
    return { key, publicB64u: String(createPublicKey(key).export({ format: 'jwk' }).x) };
}

export interface SignedRequest {
    method: string;
    /** Chemin + requête exactement tels qu'envoyés (`/api/runtime/v1/…`). */
    path: string;
    body?: unknown;
    runtimeId: string;
    key: KeyObject;
    authId?: string;
    /** Secondes Unix. */
    timestamp: number;
    nonce?: string;
}

/** En-têtes et corps d'une requête signée (04 §2). */
export function signedRequest(r: SignedRequest): { headers: Record<string, string>; body: Buffer; nonce: string } {
    const body = Buffer.from(r.body === undefined ? '' : JSON.stringify(r.body), 'utf8');
    const nonce = r.nonce ?? randomBytes(16).toString('base64url');
    const fields = { method: r.method, path: r.path, timestamp: String(r.timestamp), nonce, runtimeId: r.runtimeId, authId: r.authId, body };
    const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-synco-runtime': r.runtimeId,
        'x-synco-timestamp': fields.timestamp,
        'x-synco-nonce': nonce,
        ...(r.authId !== undefined && { 'x-synco-auth': r.authId }),
        'x-synco-signature': signRuntimeRequest(fields, r.key),
    };
    return { headers, body, nonce };
}

export interface ChannelServer {
    url: string;
    close(): Promise<void>;
}

/** Application montée comme index.ts : le canal sur `/api/runtime/v1`, AVANT tout analyseur de corps. */
export async function startProductionLikeChannel(channel: express.Router): Promise<ChannelServer> {
    const app = express();
    app.use('/api/runtime/v1', channel);
    const server: Server = await new Promise((resolve) => {
        const s = app.listen(0, () => resolve(s));
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}
