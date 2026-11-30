import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';
import type { Server } from 'http';
import type { PermissionResult } from '@/utils/getPermission.js';
import type { RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import type { ConversationDeps, FeatureDecision, PolicyFeature, PushType, SessionStatusSocketPayload, ThreadEnvelopeResetPayload, UploadTransferResult } from './conversationDeps.js';
import type { CreateTransferInput } from '@/cdn/cdnTransfers.js';
import { createThread, type ThreadCreationDeps } from '@/services/threadCreationService.js';
import type { AddThreadMembersInput } from '@/services/threadsService.js';
import type { Thread } from '@/types/types.js';
import { listSpaceMemberKeys } from '@/services/spaceMemberKeysService.js';
import type { RuntimeStreamEvent } from './runtimeStreamEvents.js';
import { DEFAULT_ORG_RUNTIME_LIMITS, type OrgRuntimePolicy } from './runtimePolicyContract.js';
import type { FakeDb } from './conversationTestkit.js';
import { isFeatureAllowed } from './featurePolicy.js';

/**
 * Applications Express de test pour L03 (sans base, sans L02). Pas un fichier de test.
 *
 * - Utilisateur : `x-test-user` pose `req.user.sub` (comme les tests existants d'aiSessions).
 * - Canal interne : `x-test-runtime` / `x-test-org` posent `req.runtime` (signature supposée
 *   vérifiée par L02) ; le corps JSON est mis dans `req.runtime.body` comme le fera L02.
 * - Second verrou : `permissiveSessionAuthorization` pose `req.runtimeSession` à partir de
 *   l'autorisation `x-synco-auth` lue en base, SANS vérifier ni révocation, ni expiration, ni
 *   délégation, ni `:sessionId` : il simule un second verrou défaillant, pour prouver que la
 *   logique métier de L03 bloque à elle seule (« bloque tout côté logique métier aussi »).
 */

export interface Recorded {
    notifications: Array<{ runtimeId: string; event: RuntimeStreamEvent }>;
    statuses: Array<{ userId: string; payload: SessionStatusSocketPayload }>;
    pushes: Array<{ userId: string; type: PushType; data: { orgId: string; sessionId?: string } }>;
    /** Appels au service d'envoi CDN (remplacé : il exige la base et la configuration du CDN). */
    uploads: Array<{ userId: string; input: CreateTransferInput }>;
    /** `thread:created` émis par le VRAI service de création de salon. */
    threadEvents: Array<{ rooms: string[]; orgId: string; threadId: string }>;
    /** `thread:key-envelope-reset` (Q21, L03d). */
    envelopeResets: Array<{ rooms: string[]; payload: ThreadEnvelopeResetPayload }>;
    /** Envois et modifications de messages de salon (services du socket remplacés, L15-rt). */
    messageWrites: Array<{ op: 'send' | 'edit'; userId: string; input: Record<string, unknown> }>;
    /** Accès à un salon privé (`addThreadMembers` remplacé, L15-rt). */
    memberAdds: Array<{ userId: string; threadId: string; input: AddThreadMembersInput }>;
    /** Tickets CDN `down` demandés au service remplacé (relais CDN, L15-cdn) : utilisateur, blob, durée en secondes. */
    downloads: Array<{ userId: string; blobId: string; ttlSecs: number }>;
}

export interface TestDepsOptions {
    policy?: Partial<OrgRuntimePolicy>;
    tools?: ToolSpec[];
    sessionAuthorization?: RequestHandler;
    /** Réponse du service d'envoi CDN remplacé (défaut : un ticket factice). */
    uploadResult?: UploadTransferResult;
    /** Politique d'org du mode autonome (défaut : refus, comme `defaultConversationDeps` avant L03h). */
    featurePolicy?: (orgId: string, userId: string, feature: PolicyFeature) => FeatureDecision;
    /** Politiques lues dans la base en mémoire par la VRAIE `isFeatureAllowed` (L03h), à la place de `featurePolicy`. */
    realFeaturePolicy?: boolean;
    /** Statut d'échec imposé aux services d'écriture de messages et de membres (L15-rt). */
    writeFailureStatus?: number;
    /** Blobs absents du disque (`signFileDownload` rend `null`). */
    missingBlobs?: string[];
    /** Appelé au début de la modification remplacée, avant l'écriture (révision concurrente simulée, relecture M1). */
    beforeEdit?: (input: { id: string }) => void;
}

function permission(role: string, isOwner: boolean): PermissionResult {
    const admin = role === 'ADMIN' || isOwner;
    const permissions = {
        READ: true, ORG_AI: admin, THREAD_CREATE: role !== 'GUEST', THREAD_CREATE_PRIVATE: admin, UPLOAD: role !== 'GUEST',
    } as unknown as PermissionResult['permissions'];
    return { role, isOwner, canWrite: true, isTargetOwner: false, permissions };
}

/** Politique d'org qui autorise et active le mode autonome (tests du mode `auto`). */
export const allowAutonomy = (): FeatureDecision => ({ allowed: true, enabled: true });

export function permissiveSessionAuthorization(fake: FakeDb): RequestHandler {
    return (req, res, next) => {
        const authId = req.header('x-synco-auth');
        const row = fake.rows('aiSessionAuthorization').find((a) => a.id === authId);
        if (!row) {
            res.status(403).json({ error: 'auth_invalid' });
            return;
        }
        req.runtimeSession = {
            authId: String(row.id),
            userId: String(row.userId),
            orgId: String(row.orgId),
            sessionId: String(row.sessionId),
            runtimeId: String(row.runtimeId),
            delegationId: String(row.delegationId),
            expiresAt: row.expiresAt as Date,
        };
        next();
    };
}

export function makeTestDeps(fake: FakeDb, options: TestDepsOptions = {}): { deps: ConversationDeps; recorded: Recorded } {
    const recorded: Recorded = { notifications: [], statuses: [], pushes: [], uploads: [], threadEvents: [], envelopeResets: [], messageWrites: [], memberAdds: [], downloads: [] };
    const memberOf = (userId: string, orgId: string) =>
        fake.rows('orgMember').find((m) => m.userId === userId && m.organizationId === orgId);
    const orgOwner = (orgId: string) => fake.rows('organization').find((o) => o.id === orgId)?.ownerId;
    const perm = (userId: string, orgId: string): PermissionResult | null => {
        const m = memberOf(userId, orgId);
        return m ? permission(String(m.role), orgOwner(orgId) === userId) : null;
    };
    const policy: OrgRuntimePolicy = {
        enabled: true,
        allowedMembers: 'all',
        maxDelegationDays: 7,
        toolPolicy: {},
        limits: DEFAULT_ORG_RUNTIME_LIMITS,
        ...options.policy,
    };
    const tools = options.tools ?? [];
    // Le VRAI service de création de salon (celui de routes/threads.ts), sur la base en mémoire.
    const threadDeps: ThreadCreationDeps = {
        db: async () => fake.asDb(),
        async getPermission(userId, target) {
            const orgId = target.orgId ?? String(fake.rows('workSpace').find((s) => s.id === target.spaceId)?.orgId ?? '');
            return perm(userId, orgId);
        },
        async isSpaceMember(userId, spaceId, p) {
            if (p.isOwner) return true;
            return ((fake.rows('workSpace').find((s) => s.id === spaceId)?.membersId as string[]) ?? []).includes(userId);
        },
        async emit(rooms, payload) {
            recorded.threadEvents.push({ rooms, orgId: payload.orgId, threadId: payload.thread.id });
        },
    };
    const deps: ConversationDeps = {
        db: async () => fake.asDb(),
        now: () => fake.now(),
        async getPermission(userId, target) {
            let orgId = target.orgId;
            if (!orgId && target.spaceId) orgId = String(fake.rows('workSpace').find((s) => s.id === target.spaceId)?.orgId ?? '');
            return orgId ? perm(userId, orgId) : null;
        },
        async requireThreadAccess(userId, threadId) {
            const t = fake.rows('thread').find((r) => r.id === threadId);
            if (!t) return { ok: false, status: 403, error: 'Unauthorized' };
            const space = t.workspaceId ? fake.rows('workSpace').find((s) => s.id === t.workspaceId) : undefined;
            const orgId = String(t.organizationId ?? space?.orgId ?? '');
            const p = perm(userId, orgId);
            if (!p) return { ok: false, status: 403, error: 'Unauthorized' };
            const members = (t.membersId as string[]) ?? [];
            if (t.isPrivate && !members.includes(userId)) return { ok: false, status: 403, error: 'privé' };
            if (space && !members.includes(userId) && !((space.membersId as string[]) ?? []).includes(userId)) {
                return { ok: false, status: 403, error: 'espace' };
            }
            return { ok: true, perm: p };
        },
        async requireSpaceAccess(userId, spaceId) {
            const s = fake.rows('workSpace').find((r) => r.id === spaceId);
            const p = s ? perm(userId, String(s.orgId)) : null;
            if (!s || !p) return { ok: false, status: 403, error: 'Unauthorized' };
            if (!((s.membersId as string[]) ?? []).includes(userId)) return { ok: false, status: 403, error: 'espace' };
            return { ok: true, perm: p };
        },
        readPolicy: async () => policy,
        async notifyRuntime(runtimeId, event) {
            recorded.notifications.push({ runtimeId, event });
        },
        async emitSessionStatus(userId, payload) {
            recorded.statuses.push({ userId, payload });
        },
        async sendPush(userId, type, data) {
            recorded.pushes.push({ userId, type, data });
        },
        // `create_thread` et `create_file` (outils des routes rt1/CDN) : leur vraie spécification sert de repli, un outil
        // inconnu n'étant jamais `auto` effectif.
        getToolSpec: async (name) => tools.find((t) => t.name === name)
            ?? (name === 'create_thread' || name === 'create_file' ? (await import('@/services/ai/toolRegistry.js')).getToolSpec(name) : undefined),
        listTools: async () => tools,
        sessionAuthorization: options.sessionAuthorization ?? permissiveSessionAuthorization(fake),
        createThread: (creator, target, body) => createThread(creator, target, body, threadDeps),
        async isFeatureAllowed(orgId, userId, feature, db) {
            if (options.realFeaturePolicy) return isFeatureAllowed(db ?? fake.asDb(), orgId, userId, feature, fake.now());
            return options.featurePolicy?.(orgId, userId, feature) ?? { allowed: false, enabled: false };
        },
        async emitThreadEnvelopeReset(rooms, payload) {
            recorded.envelopeResets.push({ rooms, payload });
        },
        // Le VRAI service de GET /api/spaces/:spaceId/members-keys, sur la base en mémoire.
        listSpaceMemberKeys: (userId, spaceId) => listSpaceMemberKeys(userId, spaceId, { db: threadDeps.db, getPermission: threadDeps.getPermission }),
        // Services du socket `send-message` / `edit-message` et de `POST /api/threads/:id/members` remplacés (ils
        // exigent Prisma et Socket.IO) : la base en mémoire reçoit le message, l'écriture est enregistrée.
        async sendThreadMessage(userId, input) {
            recorded.messageWrites.push({ op: 'send', userId, input: { ...input } });
            if (options.writeFailureStatus) return { ok: false, status: options.writeFailureStatus, error: 'refus', socketError: 'refus' };
            const row = fake.seed('message', {
                threadId: input.threadId, senderId: userId, content: input.content, nonce: input.nonce, iv: input.iv,
                replyToId: input.replyToId ?? null, edited: false,
            });
            return { ok: true, data: { id: row.id, threadId: input.threadId } };
        },
        async editThreadMessage(userId, input) {
            options.beforeEdit?.(input);
            recorded.messageWrites.push({ op: 'edit', userId, input: { ...input } });
            if (options.writeFailureStatus) return { ok: false, status: options.writeFailureStatus, error: 'refus', socketError: 'refus' };
            const row = fake.rows('message').find((m) => m.id === input.id);
            if (!row || row.senderId !== userId) return { ok: false, status: 403, error: 'Interdit.', socketError: 'Interdit.' };
            // Comme le VRAI service : écriture conditionnée à l'`iv` attendu (`updateMany`).
            if (input.expectedIv !== undefined && (row.iv ?? null) !== input.expectedIv) {
                return { ok: false, status: 409, error: 'Message modifié entre-temps.', socketError: 'Message modifié entre-temps.' };
            }
            Object.assign(row, { content: input.content, iv: input.iv, edited: true });
            return { ok: true, data: { id: input.id, threadId: String(row.threadId) } };
        },
        async addThreadMembers(userId, threadId, input) {
            recorded.memberAdds.push({ userId, threadId, input });
            if (options.writeFailureStatus) return { ok: false, status: options.writeFailureStatus, error: 'refus' };
            const t = fake.rows('thread').find((r) => r.id === threadId);
            if (t) t.membersId = [...new Set([...((t.membersId as string[]) ?? []), ...input.userIds])];
            return { ok: true, data: { id: threadId } as unknown as Thread };
        },
        // Contrôle d'accès du vrai service réduit à ce que la base en mémoire sait : le propriétaire, ou un membre de l'espace.
        async canReadStoredFile(userId, file) {
            if (file.ownerId === userId) return true;
            const space = fake.rows('workSpace').find((s) => s.id === file.workspaceId);
            return !!space && ((space.membersId as string[]) ?? []).includes(userId);
        },
        async isCurrentSpaceMember(userId, spaceId) {
            const space = fake.rows('workSpace').find((s) => s.id === spaceId);
            return !!space && ((space.membersId as string[]) ?? []).includes(userId);
        },
        async signFileDownload(userId, file, ttlSecs) {
            recorded.downloads.push({ userId, blobId: file.blobId, ttlSecs });
            if (options.missingBlobs?.includes(file.blobId)) return null;
            const row = fake.rows('storedFile').find((f) => f.id === file.id);
            return { ticket: `sct1.test.${file.blobId}.sig`, expiresAt: fake.now().getTime() + ttlSecs * 1000, size: Number(row?.size ?? 0) };
        },
        async openUploadTransfer(userId, input) {
            recorded.uploads.push({ userId, input });
            return options.uploadResult ?? {
                ok: true,
                ticket: { tid: 't-1', fileId: 'f-1', cdnUrl: 'https://cdn.test', ticket: 'tk', expiresAt: 0, size: input.size, partSize: input.partSize, partCount: 1 },
            };
        },
    };
    return { deps, recorded };
}

export interface TestServer {
    url: string;
    close(): Promise<void>;
}

async function listen(app: express.Express): Promise<TestServer> {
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

/** Routeurs utilisateur montés sur leurs préfixes réels (aiRuntimeMounts.ts). */
export async function startUserApp(mounts: Array<[string, Router]>): Promise<TestServer> {
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) req.user = { sub } as Request['user'];
        next();
    });
    for (const [prefix, router] of mounts) app.use(prefix, router);
    return listen(app);
}

/** Routeurs du canal montés derrière un garde de test qui pose `req.runtime`. */
export async function startChannelApp(routers: Router[]): Promise<TestServer> {
    const app = express();
    app.use(express.raw({ type: () => true, limit: '10mb' }));
    app.use((req: Request, res: Response, next: NextFunction) => {
        const runtimeId = req.header('x-test-runtime');
        const orgId = req.header('x-test-org');
        if (!runtimeId || !orgId) {
            res.status(401).json({ error: 'rt_sig_missing' });
            return;
        }
        const bodyBytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        let body: unknown;
        try {
            body = bodyBytes.length ? JSON.parse(bodyBytes.toString('utf8')) : undefined;
        } catch {
            res.status(400).json({ error: 'invalid_body' });
            return;
        }
        req.runtime = { runtimeId, orgId, bodyBytes, body };
        next();
    });
    for (const r of routers) app.use('/api/runtime/v1', r);
    app.use((_req: Request, res: Response) => {
        res.status(404).json({ error: 'not_found' });
    });
    return listen(app);
}

/** Requête JSON ; renvoie statut et corps analysé. */
export async function call(
    url: string,
    method: string,
    headers: Record<string, string>,
    body?: unknown,
): Promise<{ status: number; body: unknown }> {
    const res = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = text;
    }
    return { status: res.status, body: parsed };
}
