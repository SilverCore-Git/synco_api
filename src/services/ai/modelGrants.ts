import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import {
    allowedModelIds,
    isProviderId,
    normalizeAiConfig,
    type AiProviderId,
    type NormalizedAiConfig,
} from './orgAiConfig.js';

/**
 * Accords « autre fournisseur ou modèle pour une sous-tâche » (synco_ai_runtime/docs/plan/15 §6.6, 07 §14, PC140, PC151).
 *
 * Invariants :
 *  - seul l'APPAREIL de l'utilisateur écrit un accord (route utilisateur) ; aucune route du runtime n'en crée ;
 *  - un accord ne vaut que pour exactement `(fournisseur, modèle)`, dans son org, pour son utilisateur ;
 *  - un accord dont le fournisseur est désactivé ou dont le modèle a quitté la liste de l'admin n'est JAMAIS servi
 *    (contrôle à la lecture) et les accords `always` sont effacés dans la même transaction que l'écriture d'`aiConfig` ;
 *  - `once` est consommé par un `updateMany` conditionné à `consumedAt = null` (deux lectures concurrentes : une seule gagne).
 */

export type GrantScope = 'once' | 'conversation' | 'always';
export const GRANT_SCOPES: readonly GrantScope[] = ['once', 'conversation', 'always'];
export const isGrantScope = (v: unknown): v is GrantScope => typeof v === 'string' && (GRANT_SCOPES as readonly string[]).includes(v);

export type GrantErrorCode = 'invalid_body' | 'not_found' | 'model_not_allowed' | 'grant_consumed' | 'grant_conflict';
const STATUS: Record<GrantErrorCode, number> = { invalid_body: 400, not_found: 404, model_not_allowed: 403, grant_consumed: 409, grant_conflict: 409 };

export class GrantError extends Error {
    constructor(readonly code: GrantErrorCode) {
        super(code);
    }
    get status(): number {
        return STATUS[this.code];
    }
}

type GrantDb = Pick<Db, 'aiModelGrant'>;
type GrantTxDb = Pick<Db, 'aiModelGrant' | '$transaction'>;

/** `(fournisseur, modèle)` est-il encore dans la liste de l'admin ? (jamais un fournisseur personnel : PC143) */
export function isModelListed(cfg: NormalizedAiConfig, provider: string, modelId: string): boolean {
    if (!isProviderId(provider)) return false;
    const entry = cfg.providers[provider as AiProviderId];
    if (!entry?.enabled) return false;
    return allowedModelIds(entry).includes(modelId);
}

const ID = /^[A-Za-z0-9_:.@+-]{1,200}$/;

export interface CreateGrantInput {
    provider: unknown;
    modelId: unknown;
    scope: unknown;
    toolCallId: unknown;
}

/**
 * `POST …/sessions/:sessionId/model-grants` : propriétaire de la conversation (déjà vérifié par l'appelant : `session`).
 * Fournisseur activé pour l'org ET modèle dans la liste de l'admin. Idempotent par `toolCallId` (rejeu de l'appareil).
 */
export async function createGrant(
    db: GrantDb,
    aiConfig: unknown,
    session: { id: string; orgId: string; userId: string },
    input: CreateGrantInput,
): Promise<{ id: string }> {
    if (typeof input.provider !== 'string' || typeof input.modelId !== 'string' || typeof input.toolCallId !== 'string'
        || !isGrantScope(input.scope) || !ID.test(input.toolCallId) || input.modelId.length === 0 || input.modelId.length > 512) {
        throw new GrantError('invalid_body');
    }
    if (!isModelListed(normalizeAiConfig(aiConfig), input.provider, input.modelId)) throw new GrantError('model_not_allowed');
    const { provider, modelId, scope, toolCallId } = input as { provider: string; modelId: string; scope: GrantScope; toolCallId: string };

    // Une carte (`toolCallId`) = un couple (fournisseur, modèle) : un autre couple pour la même carte est un conflit
    // (rejeu falsifié ou carte confondue), jamais une réécriture silencieuse.
    for (const sessionId of [session.id, null]) {
        const prior = await db.aiModelGrant.findFirst({
            where: { orgId: session.orgId, userId: session.userId, toolCallId, sessionId },
            select: { provider: true, modelId: true },
        });
        if (prior && (prior.provider !== provider || prior.modelId !== modelId)) throw new GrantError('grant_conflict');
    }

    const same = scope === 'always'
        ? { orgId: session.orgId, userId: session.userId, scope, provider, modelId, sessionId: null }
        : { orgId: session.orgId, userId: session.userId, sessionId: session.id, toolCallId };
    const existing = await db.aiModelGrant.findFirst({ where: same, select: { id: true } });
    if (existing) return existing;
    const created = await db.aiModelGrant.create({
        data: {
            orgId: session.orgId, userId: session.userId, provider, modelId, scope, toolCallId,
            sessionId: scope === 'always' ? null : session.id,
        },
        select: { id: true },
    });
    return created;
}

/** `DELETE …/sessions/:sessionId/model-grants/:id` : retrait d'un accord de CETTE conversation (réglage « Autorisations de cette conversation »). */
export async function deleteSessionGrant(db: GrantDb, session: { id: string; orgId: string; userId: string }, id: string): Promise<void> {
    const r = await db.aiModelGrant.deleteMany({ where: { id, sessionId: session.id, orgId: session.orgId, userId: session.userId } });
    if (r.count === 0) throw new GrantError('not_found');
}

/** `GET …/model-grants` : les accords `always` de l'utilisateur dans l'org (réglages IA), bornés (un par fournisseur × modèle). */
export async function listAlways(db: GrantDb, aiConfig: unknown, orgId: string, userId: string) {
    const cfg = normalizeAiConfig(aiConfig);
    const rows = await db.aiModelGrant.findMany({
        where: { orgId, userId, scope: 'always', sessionId: null },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, provider: true, modelId: true, createdAt: true },
    });
    return rows.filter((r) => isModelListed(cfg, r.provider, r.modelId));
}

/** Accord d'une conversation tel que l'utilisateur le voit (« Autorisations de cette conversation »). */
export interface SessionGrantView { id: string; provider: string; modelId: string; scope: string; consumed: boolean; createdAt: Date }

/**
 * `GET …/sessions/:sessionId/model-grants` (revue L20 SR5) : les accords `once` et `conversation` de CETTE conversation,
 * propriétaire seulement (l'appelant a vérifié la session), consommés compris (marqués), bornés. Les `always` sont listés
 * par `GET …/model-grants`. Un accord dont le modèle a quitté la liste reste montré : il n'est plus servi, mais
 * l'utilisateur peut le retirer.
 */
export async function listSessionGrants(db: GrantDb, session: { id: string; orgId: string; userId: string }): Promise<SessionGrantView[]> {
    const rows = await db.aiModelGrant.findMany({
        where: { sessionId: session.id, orgId: session.orgId, userId: session.userId, scope: { in: ['once', 'conversation'] } },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, provider: true, modelId: true, scope: true, consumedAt: true, createdAt: true },
    });
    return rows.map((r) => ({ id: r.id, provider: r.provider, modelId: r.modelId, scope: r.scope, consumed: r.consumedAt !== null, createdAt: r.createdAt }));
}

/**
 * `DELETE …/model-grants/:id` : révocation d'un accord `always`. Revue L20 SR5 : dans la même transaction, les accords
 * `once` non consommés et `conversation` du même `(org, utilisateur, fournisseur, modèle)` partent aussi ; sinon une
 * carte « une fois » acceptée avant le « toujours » restait servie au runtime après la révocation. Une requête
 * `deleteMany` par portée de couple, jamais une rangée par membre.
 */
export async function revokeAlways(db: GrantTxDb, orgId: string, userId: string, id: string): Promise<void> {
    await db.$transaction(async (tx) => {
        const row = await tx.aiModelGrant.findFirst({
            where: { id, orgId, userId, scope: 'always', sessionId: null },
            select: { provider: true, modelId: true },
        });
        if (!row) throw new GrantError('not_found');
        const r = await tx.aiModelGrant.deleteMany({ where: { id, orgId, userId, scope: 'always', sessionId: null } });
        if (r.count === 0) throw new GrantError('not_found');
        await tx.aiModelGrant.deleteMany({
            where: { orgId, userId, provider: row.provider, modelId: row.modelId, scope: { in: ['once', 'conversation'] }, consumedAt: null },
        });
    });
}

/** Accord servi au runtime, avec sa portée (`sessionId` nul pour `always`), que le superviseur recompare (échec fermé). */
export interface RuntimeGrant { id: string; provider: string; modelId: string; scope: string; sessionId: string | null; userId: string }

/**
 * Portée d'un accord pour une conversation (15 §6.6, PC151) : propriétaire de la conversation, et cette conversation
 * pour `once` / `conversation`, aucune pour `always`. Recontrôlé après la requête : un accord hors portée n'est jamais
 * servi, même si un filtre de la requête venait à manquer.
 */
export function inRuntimeScope(
    row: { scope: string; sessionId: string | null; userId: string; orgId: string },
    session: { id: string; orgId: string; userId: string },
): boolean {
    if (row.userId !== session.userId || row.orgId !== session.orgId) return false;
    if (row.scope === 'always') return row.sessionId === null;
    return (row.scope === 'once' || row.scope === 'conversation') && row.sessionId === session.id;
}

/**
 * `GET /api/runtime/v1/conversations/:sessionId/model-grants` : accords non consommés de la conversation ET accords
 * `always` du propriétaire dans cette org, filtrés sur la liste COURANTE de l'admin (un accord retiré n'est plus servi).
 * `provider` et `modelId` filtrent sur l'égalité stricte.
 */
export async function listForRuntime(
    db: GrantDb,
    aiConfig: unknown,
    session: { id: string; orgId: string; userId: string },
    filter: { provider?: string; modelId?: string } = {},
): Promise<RuntimeGrant[]> {
    const cfg = normalizeAiConfig(aiConfig);
    const match = { ...(filter.provider && { provider: filter.provider }), ...(filter.modelId && { modelId: filter.modelId }) };
    const rows = await db.aiModelGrant.findMany({
        where: {
            orgId: session.orgId,
            userId: session.userId,
            consumedAt: null,
            ...match,
            OR: [{ sessionId: session.id }, { scope: 'always', sessionId: null }],
        },
        orderBy: { createdAt: 'asc' },
        take: 200,
        select: { id: true, provider: true, modelId: true, scope: true, sessionId: true, userId: true, orgId: true },
    });
    return rows
        .filter((r) => inRuntimeScope(r, session) && isModelListed(cfg, r.provider, r.modelId))
        .map((r) => ({ id: r.id, provider: r.provider, modelId: r.modelId, scope: r.scope, sessionId: r.sessionId, userId: r.userId }));
}

/**
 * `POST …/model-grants/:id/consume` : `scope = once` seulement ; `consumedAt` posé par un `updateMany` conditionné.
 * Accord inconnu, d'une autre conversation ou utilisateur, retiré de la liste, ou d'une autre portée : `404`.
 * Déjà consommé : `409 grant_consumed`.
 */
export async function consumeGrant(
    db: GrantDb,
    aiConfig: unknown,
    session: { id: string; orgId: string; userId: string },
    id: string,
    now: Date,
): Promise<void> {
    const row = await db.aiModelGrant.findFirst({
        where: { id, sessionId: session.id, orgId: session.orgId, userId: session.userId, scope: 'once' },
        select: { provider: true, modelId: true, consumedAt: true },
    });
    if (!row || !isModelListed(normalizeAiConfig(aiConfig), row.provider, row.modelId)) throw new GrantError('not_found');
    if (row.consumedAt) throw new GrantError('grant_consumed');
    const r = await db.aiModelGrant.updateMany({
        where: { id, sessionId: session.id, orgId: session.orgId, userId: session.userId, scope: 'once', consumedAt: null },
        data: { consumedAt: now },
    });
    if (r.count === 0) throw new GrantError('grant_consumed');
}

/**
 * Effacement des accords `always` devenus caducs (PC151), à appeler DANS la transaction qui écrit `aiConfig` : fournisseur
 * désactivé ou modèle retiré de la liste (`modelId`, `lightModelId`, `strongModelId`). Un `distinct` borne la lecture à
 * `(fournisseur, modèle)`, jamais à une rangée par membre.
 */
export async function pruneAlwaysGrants(tx: GrantDb, orgId: string, cfg: NormalizedAiConfig): Promise<number> {
    const pairs = await tx.aiModelGrant.findMany({
        where: { orgId, scope: 'always' },
        distinct: ['provider', 'modelId'],
        select: { provider: true, modelId: true },
    });
    let deleted = 0;
    for (const p of pairs) {
        if (isModelListed(cfg, p.provider, p.modelId)) continue;
        deleted += (await tx.aiModelGrant.deleteMany({ where: { orgId, scope: 'always', provider: p.provider, modelId: p.modelId } })).count;
    }
    return deleted;
}
