import { createPublicKey, verify as verifySignature } from 'crypto';
import { z } from 'zod';
import { createThreadSchema, SIGNATURE_B64_MAX } from '@/validators/index.js';
import { pqVerify, SIG_LENGTHS } from '@/utils/pqSig.js';
import type { Thread } from '@/types/types.js';
import type { TransferTicket } from '@/cdn/cdnTransfers.js';
import { err, ok, type L03ErrorCode, type Result, type ServiceCtx } from './conversationResult.js';
import type { AuthorizedConversation } from './conversationLease.js';
import { checkToolGate, effectiveToolPolicy } from './conversationTools.js';
import { beginAgentAction, finishAgentAction } from './actionPlanExec.js';
import { planRefSchema } from './actionPlanSchemas.js';
import { checkAutonomy, isAutoDelegation, isAutonomyPermitted } from './autonomy.js';
import { formatIntSchema, idSchema } from './conversationValidation.js';
import { decodeB64Exact, parseEcPublicJwk } from './runtimeFormats.js';

/**
 * Données E2EE de l'org servies au runtime (04 §4.3), DANS LE PÉRIMÈTRE de la délégation :
 *   1. la ressource appartient à l'org de l'autorisation (sinon `out_of_scope`, sans confirmer
 *      son existence) ;
 *   2. l'utilisateur y a accès MAINTENANT, par les mêmes helpers que ses routes HTTP
 *      (`requireThreadAccess`, `requireSpaceAccess`) — sinon `forbidden` ;
 *   3. la délégation active contient l'entrée de la clé nécessaire — sinon `key_not_delegated`.
 * Aucune route ne touche aux DM (modèles DMConversation/DMMessage) ni au support : elles
 * n'existent pas sur le canal.
 */

async function hasEntry(ctx: ServiceCtx, delegationId: string, kind: 'thread' | 'space', ref: string): Promise<boolean> {
    const e = await ctx.db.aiRuntimeDelegationEntry.findFirst({ where: { delegationId, kind, ref }, select: { id: true } });
    return !!e;
}

/** Org d'un salon (salon de l'org ou d'un espace de l'org), ou null. */
export async function threadOrg(ctx: ServiceCtx, threadId: string): Promise<string | null> {
    const t = await ctx.db.thread.findUnique({ where: { id: threadId }, select: { organizationId: true, workspaceId: true } });
    if (!t) return null;
    if (t.organizationId) return t.organizationId;
    if (!t.workspaceId) return null;
    const s = await ctx.db.workSpace.findUnique({ where: { id: t.workspaceId }, select: { orgId: true } });
    return s?.orgId ?? null;
}

export interface RuntimeThreadMessage {
    id: string;
    threadId: string;
    senderId: string | null;
    content: string;
    nonce: string;
    iv: string | null;
    replyToId: string | null;
    edited: boolean;
    /** Version de la clé du salon (14 §4.2) ; `null` = 1. */
    keyVersion: number | null;
    createdAt: string;
    updatedAt: string;
}

export async function readThreadMessages(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    threadId: string,
    before: string | undefined,
    limit: number,
    after?: string,
): Promise<Result<{ messages: RuntimeThreadMessage[] }>> {
    const { userId, orgId } = conv.session;
    if ((await threadOrg(ctx, threadId)) !== orgId) return err('out_of_scope');
    const access = await ctx.deps.requireThreadAccess(userId, threadId);
    if (!access.ok || !access.perm.permissions['READ']) return err('forbidden');
    if (!(await hasEntry(ctx, conv.delegationId, 'thread', threadId))) return err('key_not_delegated');

    // `before` et `after` exclusifs (L15-rt, 04 §4.3) ; chacun doit être un message de CE salon.
    if (before && after) return err('invalid_body');
    let createdBefore: Date | undefined;
    if (before) {
        const m = await ctx.db.message.findFirst({ where: { id: before, threadId }, select: { createdAt: true } });
        if (!m) return err('invalid_body');
        createdBefore = m.createdAt;
    }
    let createdAfter: Date | undefined;
    if (after) {
        const m = await ctx.db.message.findFirst({ where: { id: after, threadId }, select: { createdAt: true } });
        if (!m) return err('invalid_body');
        createdAfter = m.createdAt;
    }
    // `after` : les plus anciens après le repère (ordre croissant) ; sinon les plus récents (décroissant, retourné).
    const rows = await ctx.db.message.findMany({
        where: { threadId, ...(createdBefore ? { createdAt: { lt: createdBefore } } : {}), ...(createdAfter ? { createdAt: { gt: createdAfter } } : {}) },
        orderBy: createdAfter ? [{ createdAt: 'asc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        select: {
            id: true, threadId: true, senderId: true, content: true, nonce: true, iv: true, replyToId: true,
            edited: true, keyVersion: true, createdAt: true, updatedAt: true,
        },
    });
    return ok({
        messages: (createdAfter ? rows : rows.reverse()).map((m) => ({
            id: m.id,
            threadId: m.threadId,
            senderId: m.senderId,
            content: m.content,
            nonce: m.nonce,
            iv: m.iv ?? null,
            replyToId: m.replyToId ?? null,
            edited: !!m.edited,
            keyVersion: m.keyVersion ?? null,
            createdAt: m.createdAt.toISOString(),
            updatedAt: m.updatedAt.toISOString(),
        })),
    });
}

/**
 * Maillons `skc1` d'un salon ou d'un espace (docs/plan/14 §7) : `GET /e2ee/key-chain/:kind/:ref?from=&limit=`. Mêmes contrôles
 * que les autres lectures du canal, dans l'ordre : ressource de l'org de l'autorisation (`out_of_scope`), accès ACTUEL de
 * l'utilisateur (`forbidden`), entrée de la clé dans la délégation (`key_not_delegated`). L'API ne peut pas ouvrir un maillon :
 * le superviseur le fait à partir d'une clé ouverte de la délégation de ce propriétaire.
 */
export async function readKeyChain(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    kind: 'thread' | 'space',
    ref: string,
    from: number | undefined,
    limit: number,
): Promise<Result<{ links: Array<{ version: number; chain: string }>; next: number | null }>> {
    const { userId, orgId } = conv.session;
    let current: number;
    if (kind === 'thread') {
        if ((await threadOrg(ctx, ref)) !== orgId) return err('out_of_scope');
        if (!(await ctx.deps.requireThreadAccess(userId, ref)).ok) return err('forbidden');
        current = (await ctx.db.thread.findUnique({ where: { id: ref }, select: { keyVersion: true } }))?.keyVersion ?? 1;
    } else {
        const space = await ctx.db.workSpace.findUnique({ where: { id: ref }, select: { orgId: true } });
        if (!space || space.orgId !== orgId) return err('out_of_scope');
        if (!(await ctx.deps.requireSpaceAccess(userId, ref)).ok) return err('forbidden');
        current = (await ctx.db.workspaceKey.findFirst({ where: { workspaceId: ref }, orderBy: { version: 'desc' }, select: { version: true } }))?.version ?? 1;
    }
    if (!(await hasEntry(ctx, conv.delegationId, kind, ref))) return err('key_not_delegated');
    const rows = await ctx.db.e2eeKeyChainLink.findMany({
        where: { kind, ref, version: { lte: Math.min(from ?? current, current) } },
        orderBy: { version: 'desc' },
        take: limit,
        select: { version: true, chain: true },
    });
    const last = rows[rows.length - 1];
    return ok({ links: rows, next: rows.length === limit && last && last.version > 2 ? last.version - 1 : null });
}

export async function readWorkspaceSearchIndex(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    workspaceId: string,
): Promise<Result<{ indexes: Array<Record<string, unknown>> }>> {
    const { userId, orgId } = conv.session;
    const space = await ctx.db.workSpace.findUnique({ where: { id: workspaceId }, select: { orgId: true } });
    if (!space || space.orgId !== orgId) return err('out_of_scope');
    const access = await ctx.deps.requireSpaceAccess(userId, workspaceId);
    if (!access.ok) return err('forbidden');
    if (!(await hasEntry(ctx, conv.delegationId, 'space', workspaceId))) return err('key_not_delegated');
    // Sans `threadKeys` : le runtime a les clés par la délégation (04 §4.3).
    const indexes = await ctx.db.encryptedSearchIndex.findMany({
        where: { workspaceId },
        select: { id: true, workspaceId: true, threadId: true, type: true, resourceId: true, encryptedBlob: true, iv: true, createdAt: true, updatedAt: true },
    });
    return ok({ indexes });
}

export interface RuntimeMemberKey {
    userId: string;
    publicKey: string | null;
    publicSignKey: string | null;
}

/**
 * Clés publiques des membres d'un ESPACE (00 §6 Q23 b, PC5, L03d), pour sceller la clé d'un salon
 * d'espace pour tous ses membres. Contrôles du canal, dans l'ordre : espace de l'org de
 * l'autorisation (`out_of_scope`, inconnu ou autre org : même réponse) ; l'utilisateur de
 * l'autorisation est membre de l'espace MAINTENANT (`requireSpaceAccess`, `forbidden`) ; puis le MÊME
 * service que `GET /api/spaces/:spaceId/members-keys`. Seuls les membres encore membres de l'org sont
 * rendus (un identifiant périmé de `membersId` ne reçoit jamais de clé). Aucune entrée de délégation
 * n'est exigée : ce sont des clés publiques.
 */
export async function listSpaceMemberKeysForRuntime(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    spaceId: string,
): Promise<Result<RuntimeMemberKey[]>> {
    const { userId, orgId } = conv.session;
    const space = await ctx.db.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } });
    if (!space || space.orgId !== orgId) return err('out_of_scope');
    const access = await ctx.deps.requireSpaceAccess(userId, spaceId);
    if (!access.ok) return err('forbidden');
    const listed = await ctx.deps.listSpaceMemberKeys(userId, spaceId);
    if (!listed.ok) return err(channelCodeForStatus(listed.status));
    const ids = listed.data.map((u) => u.id);
    const members = ids.length
        ? new Set((await ctx.db.orgMember.findMany({ where: { organizationId: orgId, userId: { in: ids } }, select: { userId: true } })).map((m) => m.userId))
        : new Set<string>();
    return ok(listed.data.filter((u) => members.has(u.id)).map((u) => ({ userId: u.id, publicKey: u.publicKey, publicSignKey: u.publicSignKey })));
}

/** Clés publiques (chiffrement, signature) des membres de l'org, pour sceller une nouvelle clé. */
export async function listMemberKeys(ctx: ServiceCtx, orgId: string) {
    const members = await ctx.db.orgMember.findMany({ where: { organizationId: orgId }, select: { userId: true } });
    if (!members.length) return [];
    const users = await ctx.db.user.findMany({
        where: { id: { in: members.map((m) => m.userId) } },
        select: { id: true, publicKey: true, publicSignKey: true },
    });
    return users.map((u) => ({ userId: u.id, publicKey: u.publicKey ?? null, publicSignKey: u.publicSignKey ?? null }));
}

// ---------------------------------------------------------------------------
// Écritures pour le compte de l'utilisateur (04 §4.3) : actions d'outils du worker
// ---------------------------------------------------------------------------

/**
 * Ces deux routes sont l'exécution d'outils du worker (`create_thread`, `create_file` : catégorie
 * `client` du registre, la cryptographie est faite par le worker) : comme `tools/:name/execute`,
 * elles exigent le bail courant (`leaseEpoch`, 07 §4) et respectent la politique D5 de l'org
 * (`deny` → `tool_denied_by_policy`) — checkToolGate.
 */
export const RUNTIME_THREAD_TOOL = 'create_thread';
export const RUNTIME_UPLOAD_TOOL = 'create_file';

/**
 * Engagement FC4 (SHA-256, b64) et signature de la `csk` du runtime : ECDSA P-256 P1363 (64 octets, b64,
 * runtime v1, 03 §10) ou ML-DSA-87 (4 627 octets, runtime v2, D42). Base64
 * CANONIQUE exigé (bits de fin nuls, `decodeB64Exact`), comme `from_b64` de la crate : une valeur
 * que les clients stricts refusent ne doit jamais être posée (elle ne peut plus être remplacée).
 */
export const commitmentSchema = z.string().refine((v) => decodeB64Exact(v, 32) !== null);
export const rtSignatureSchema = z.string().max(SIGNATURE_B64_MAX).refine((v) => RT_SIGNATURE_LENGTHS.some((n) => decodeB64Exact(v, n) !== null));
const RT_SIGNATURE_LENGTHS = [64, SIG_LENGTHS['ML-DSA-87'].signature];
/** Domaine ML-DSA de l'enveloppe rt1 signée par la `csk` d'un runtime v2 (D42). */
export const RT_ENTRY_DOMAIN = 'synco-e5-rt-entry';

/**
 * Corps de `POST /e2ee/threads` : champs de `createThreadSchema` (validators/index.ts) + `spaceId?`
 * + `leaseEpoch`. Strict : aucun champ inconnu (en particulier aucun `creatorId`, toujours posé par
 * l'API = `rt1:<delegationId>` de l'autorisation). Enveloppe rt1 (03 §10) : `commitment` et
 * `signature` ensemble ou pas du tout, au format de keyPinning/keyEnvelope.
 */
export const runtimeCreateThreadSchema = createThreadSchema
    .extend({
        // Facultatif sur le canal (00 §6 Q23 a, L03d) : absent → catégorie par défaut posée par l'API.
        categoryId: createThreadSchema.shape.categoryId.optional(),
        spaceId: idSchema.optional(),
        leaseEpoch: formatIntSchema,
        /** Verrou des plans d'action (12 §8.4) : obligatoire quand la politique effective de `create_thread` est `ask`. */
        plan: planRefSchema.optional(),
        commitment: commitmentSchema.optional(),
        signature: rtSignatureSchema.optional(),
    })
    .strict()
    .refine((b) => (b.commitment === undefined) === (b.signature === undefined), { message: 'commitment et signature vont ensemble' });

/**
 * Corps de `POST /e2ee/cdn/uploads` : champs de `POST /api/cdn/transfers/uploads`
 * (cdnTransferRoutes.ts) restreints à la destination de l'outil `create_file` (un espace, un
 * dossier facultatif) + `leaseEpoch`. Jamais de DM, de support, de message ni de tâche : ces
 * destinations n'existent pas sur le canal. `orgId`, s'il est fourni, doit être celui de
 * l'autorisation.
 */
export const runtimeUploadSchema = z
    .object({
        leaseEpoch: formatIntSchema,
        orgId: idSchema.optional(),
        /** Verrou des plans d'action (12 §8.4) : obligatoire en mode plan, et en mode autonome quand la politique de `create_file` est `ask`. */
        plan: planRefSchema.optional(),
        workspaceId: idSchema,
        folderId: idSchema.optional(),
        fileName: z.string().min(1).max(255),
        size: z.number().int().nonnegative(),
        partSize: z.number().int().positive(),
        mimeType: z.string().max(255).optional(),
        encryptedFileKey: z.string().min(1).max(4096),
        keyVersion: z.number().int().positive(),
        iv: z.string().min(1).max(128),
    })
    .strict();

export type RuntimeCreateThreadBody = z.infer<typeof runtimeCreateThreadSchema>;
export type RuntimeUploadBody = z.infer<typeof runtimeUploadSchema>;

/** Erreur métier d'un service HTTP partagé (statut) → code du canal (04 §8), sans le message. */
export function channelCodeForStatus(status: number): L03ErrorCode {
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    if (status === 429) return 'rate_limited';
    return 'invalid_body';
}

/**
 * Catégorie par défaut d'un salon créé par le runtime sans `categoryId` (00 §6 Q23 a, PC5, L03d) :
 * la PREMIÈRE catégorie que l'utilisateur voit en tête de la cible, dans l'ordre d'affichage de l'app
 * (`index` croissant, puis `createdAt`, puis `id` pour départager), avec la même visibilité que les
 * routes de liste HTTP (`GET /api/categories/org/:orgId` : toutes celles de l'accueil de l'org ;
 * `GET /api/categories/space/:spaceId` : celles de l'espace dont il est membre). Règle simple et
 * prévisible : le salon apparaît là où l'utilisateur regarde en premier ; aucune catégorie n'est créée
 * pour lui. Aucune catégorie → `409 no_default_category` (le worker le rapporte au modèle).
 * Espace : l'accès est vérifié AVANT, pour ne rien apprendre des catégories d'un espace interdit.
 */
async function defaultCategoryId(
    ctx: ServiceCtx,
    userId: string,
    target: { kind: 'org'; orgId: string } | { kind: 'space'; spaceId: string },
): Promise<Result<string>> {
    if (target.kind === 'space') {
        const access = await ctx.deps.requireSpaceAccess(userId, target.spaceId);
        if (!access.ok) return err('forbidden');
    }
    const category = await ctx.db.category.findFirst({
        where: target.kind === 'space'
            ? { workspaceId: target.spaceId, membersId: { has: userId } }
            : { organizationId: target.orgId },
        orderBy: [{ index: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
    });
    return category ? ok(category.id) : err('no_default_category');
}

/**
 * Salon créé par le runtime pour l'utilisateur de l'autorisation (04 §4.3, 03 §10) : MÊME service
 * que `POST /api/threads/org/:orgId` / `/space/:spaceId`, donc mêmes permissions
 * (THREAD_CREATE, THREAD_CREATE_PRIVATE, membre de l'espace, destinataires membres de l'org).
 * Clés : `creatorId = rt1:<delegationId de l'autorisation>`. Le runtime ajoute ensuite l'entrée de
 * la clé à la délégation par `POST /delegations/:delegationId/entries` (03 §10).
 */
export async function createRuntimeThread(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    runtimeId: string,
    body: RuntimeCreateThreadBody,
): Promise<Result<Thread>> {
    const { userId, orgId } = conv.session;
    const gate = await checkToolGate(ctx, orgId, RUNTIME_THREAD_TOOL, { sessionId: conv.session.id, authId: conv.authId, runtimeId, leaseEpoch: body.leaseEpoch });
    if (!gate.ok) return gate;
    // 12 §10.4 : un salon `rt1:` n'existe qu'en mode autonome (délégation `auto`, politique de l'org).
    const autonomy = await checkAutonomy(ctx, conv.delegationId, orgId, userId);
    if (!autonomy.ok) return autonomy;

    const { spaceId, leaseEpoch: _leaseEpoch, plan: planRef, ...fields } = body;
    // 12 §8.4 : politique effective de `create_thread` à `ask` → l'appel porte `plan: { planId, n }`.
    const needsPlan = effectiveToolPolicy(gate.value.toolPolicy, RUNTIME_THREAD_TOOL, await ctx.deps.getToolSpec(RUNTIME_THREAD_TOOL)) === 'ask';
    if (needsPlan && !planRef) return err('action_not_accepted');
    if (spaceId !== undefined) {
        // Espace d'une autre org, ou inexistant : même réponse (sans confirmer son existence).
        const space = await ctx.db.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } });
        if (!space || space.orgId !== orgId) return err('out_of_scope');
    }
    const target = spaceId !== undefined ? { kind: 'space' as const, spaceId } : { kind: 'org' as const, orgId };
    let categoryId = fields.categoryId;
    if (categoryId === undefined) {
        const fallback = await defaultCategoryId(ctx, userId, target);
        if (!fallback.ok) return fallback;
        categoryId = fallback.value;
    }
    // Le verrou et l'entrée de l'action en `executing` juste avant l'écriture : un refus de portée n'use pas l'action.
    const locked = planRef ? await beginAgentAction(ctx, { sessionId: conv.session.id, userId, orgId, authId: conv.authId, runtimeId }, planRef, 'thread_create') : null;
    if (locked && !locked.ok) return locked;
    let created: Awaited<ReturnType<ServiceCtx['deps']['createThread']>>;
    try {
        created = await ctx.deps.createThread({ userId, keyCreatorId: `rt1:${conv.delegationId}` }, target, { ...fields, categoryId });
    } catch (error) {
        if (locked) await finishAgentAction(ctx, locked.value, { state: 'unknown_outcome' });
        throw error;
    }
    if (!created.ok) {
        if (locked) await finishAgentAction(ctx, locked.value, { state: 'failed' });
        return err(channelCodeForStatus(created.status));
    }
    const thread = created.data.thread;
    if (locked) {
        await finishAgentAction(ctx, locked.value, { state: 'done', output: { id: thread.id, ...(spaceId !== undefined ? { spaceId } : {}) } });
    }
    return ok(thread);
}

/**
 * Envoi CDN ouvert pour l'utilisateur (outil `create_file`, 04 §4.3) : MÊME service que
 * `POST /api/cdn/transfers/uploads` (`openCreateTransfer` : UPLOAD, membre de l'espace, dossier de
 * l'espace, module Fichiers, quota), précédé des contrôles de périmètre du canal : espace de l'org
 * de l'autorisation, accessible maintenant, clé de l'espace (`keyVersion`) dans la délégation.
 */
export async function openRuntimeUpload(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    runtimeId: string,
    body: RuntimeUploadBody,
): Promise<Result<TransferTicket>> {
    const { userId, orgId } = conv.session;
    if (body.orgId !== undefined && body.orgId !== orgId) return err('out_of_scope');
    const gate = await checkToolGate(ctx, orgId, RUNTIME_UPLOAD_TOOL, { sessionId: conv.session.id, authId: conv.authId, runtimeId, leaseEpoch: body.leaseEpoch });
    if (!gate.ok) return gate;
    // Verrou (12 §8.4, §10.4). Mode autonome : délégation `auto` et politique de l'org permises (`checkAutonomy`),
    // et le plan reste exigé quand la politique effective est `ask`. Mode plan : toujours un plan avec une action acceptée.
    const autonomy = await checkAutonomy(ctx, conv.delegationId, orgId, userId);
    if (!autonomy.ok && autonomy.code !== 'autonomy_required') return autonomy;
    const needsPlan = !autonomy.ok
        || effectiveToolPolicy(gate.value.toolPolicy, RUNTIME_UPLOAD_TOOL, await ctx.deps.getToolSpec(RUNTIME_UPLOAD_TOOL)) === 'ask';
    if (needsPlan && !body.plan) return err('action_not_accepted');

    const space = await ctx.db.workSpace.findUnique({ where: { id: body.workspaceId }, select: { orgId: true } });
    if (!space || space.orgId !== orgId) return err('out_of_scope');
    const access = await ctx.deps.requireSpaceAccess(userId, body.workspaceId);
    if (!access.ok) return err('forbidden');
    // Le fichier est chiffré par la clé de l'espace (version keyVersion, fileKeys.ts côté app) :
    // sans elle dans la délégation, le runtime n'a rien pu chiffrer d'utilisable.
    const key = await ctx.db.aiRuntimeDelegationEntry.findFirst({
        where: { delegationId: conv.delegationId, kind: 'space', ref: body.workspaceId, version: body.keyVersion },
        select: { id: true },
    });
    if (!key) return err('key_not_delegated');

    // L'entrée de l'action en `executing` juste avant l'ouverture : un refus de portée n'use pas l'action.
    const locked = body.plan ? await beginAgentAction(ctx, { sessionId: conv.session.id, userId, orgId, authId: conv.authId, runtimeId }, body.plan, 'file_create') : null;
    if (locked && !locked.ok) return locked;
    const { leaseEpoch: _leaseEpoch, orgId: _orgId, plan: _plan, ...content } = body;
    let opened: Awaited<ReturnType<ServiceCtx['deps']['openUploadTransfer']>>;
    try {
        opened = await ctx.deps.openUploadTransfer(userId, { ...content, orgId });
    } catch (error) {
        if (locked) await finishAgentAction(ctx, locked.value, { state: 'unknown_outcome' });
        throw error;
    }
    if (!opened.ok) {
        if (locked) await finishAgentAction(ctx, locked.value, { state: 'failed' });
        return err(channelCodeForStatus(opened.status));
    }
    if (locked) await finishAgentAction(ctx, locked.value, { state: 'done' });
    return ok(opened.ticket);
}

// ---------------------------------------------------------------------------
// Enveloppe rt1 posée APRÈS la création d'un salon par le runtime (00 §6 Q11 = B, L03c)
// ---------------------------------------------------------------------------

/**
 * L'id d'un salon est tiré par l'API pendant `POST /e2ee/threads` : le runtime ne peut signer
 * `ctx = thread:<threadId>` qu'après. `POST /e2ee/threads/:threadId/key-envelope` pose alors, UNE
 * fois, `commitment` et `signature` (03 §10) sur les ThreadKey que CETTE délégation a créées.
 *
 * Corps strict : `{ leaseEpoch, ctx, version, commitment, signature }`. `ctx` et `version` sont ceux
 * que le runtime a signés : ils doivent désigner le salon du chemin (`thread:<threadId>`) et la seule
 * version d'une clé de salon (1, ThreadKey n'a pas de version).
 */
export const THREAD_KEY_VERSION = 1;

export const runtimeThreadEnvelopeSchema = z
    .object({
        leaseEpoch: formatIntSchema,
        ctx: z.string().max(80),
        version: z.number().int(),
        commitment: commitmentSchema,
        signature: rtSignatureSchema,
    })
    .strict();
export type RuntimeThreadEnvelopeBody = z.infer<typeof runtimeThreadEnvelopeSchema>;

/** Octets signés par la clé `csk` du runtime (03 §10). */
export function rt1EnvelopeBytes(ctxValue: string, version: number, commitment: string, delegationId: string): string {
    return `synco-key-envelope-rt-v1|${ctxValue}|${version}|${commitment}|${delegationId}`;
}

/**
 * Vérifie la signature de la clé `csk` du certificat du runtime (JWK canonique stocké à l'appairage) :
 * ECDSA P-256 SHA-256 (P1363, b64) pour un runtime v1, ML-DSA-87 au domaine `synco-e5-rt-entry` pour
 * un runtime v2 (D42) ; la clé décide de l'algorithme. L'API n'a pas la clé du salon : elle ne vérifie pas
 * `commitment` (le client le fait), mais refuse une enveloppe que la clé du runtime n'a pas signée,
 * puisqu'une enveloppe posée ne peut plus être remplacée.
 */
export function verifyRt1Envelope(cskJwk: unknown, bytes: string, signatureB64: string): boolean {
    let jwk: unknown = cskJwk;
    if (typeof cskJwk === 'string') {
        try {
            jwk = JSON.parse(cskJwk);
        } catch {
            return false;
        }
    }
    if (jwk && typeof jwk === 'object' && (jwk as Record<string, unknown>).kty === 'AKP') {
        const sig = decodeB64Exact(signatureB64, SIG_LENGTHS['ML-DSA-87'].signature);
        if (!sig) return false;
        try {
            return pqVerify(jwk, sig, new TextEncoder().encode(bytes), RT_ENTRY_DOMAIN, 'ML-DSA-87');
        } catch {
            return false;
        }
    }
    const parsed = parseEcPublicJwk(jwk);
    if (!parsed) return false;
    const sig = decodeB64Exact(signatureB64, 64);
    if (!sig) return false;
    try {
        const key = createPublicKey({ key: { ...parsed }, format: 'jwk' });
        return verifySignature('sha256', Buffer.from(bytes, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, sig);
    } catch {
        return false;
    }
}

/**
 * Pose de l'enveloppe rt1 d'un salon créé par le runtime. Contrôles, dans l'ordre :
 *   1. corps (`invalid_body`), `ctx = thread:<threadId>` et `version = 1` (`invalid_body`) ;
 *   2. porte de l'outil `create_thread` : module IA, D5, bail courant (`ai_disabled`,
 *      `tool_denied_by_policy`, `lease_conflict`) ;
 *   3. salon de l'org de l'autorisation (`out_of_scope`), accessible MAINTENANT à l'utilisateur
 *      (`forbidden`) ;
 *   4. au moins une ThreadKey du salon de `creatorId = rt1:<delegationId de l'autorisation>`
 *      jamais réinitialisée (`forbidden` : salon créé par quelqu'un d'autre, par une délégation
 *      précédente, ou réinitialisé — la nouvelle pose passe par `reposeRuntimeThreadEnvelope`) ;
 *   5. signature vérifiée par la clé `csk` du runtime (`invalid_body`) ;
 *   6. une seule fois : écriture conditionnée (`commitment` et `signature` encore nuls) ; une
 *      enveloppe DIFFÉRENTE déjà posée → `envelope_exists` ; la même → succès idempotent.
 * Succès : `{ threadId, updated }` (nombre de ThreadKey écrites par cet appel).
 */
export async function postRuntimeThreadEnvelope(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    runtimeId: string,
    threadId: string,
    body: RuntimeThreadEnvelopeBody,
): Promise<Result<{ threadId: string; updated: number }>> {
    if (body.ctx !== `thread:${threadId}` || body.version !== THREAD_KEY_VERSION) return err('invalid_body');
    const { userId, orgId } = conv.session;
    const gate = await checkToolGate(ctx, orgId, RUNTIME_THREAD_TOOL, { sessionId: conv.session.id, authId: conv.authId, runtimeId, leaseEpoch: body.leaseEpoch });
    if (!gate.ok) return gate;
    const autonomy = await checkAutonomy(ctx, conv.delegationId, orgId, userId);
    if (!autonomy.ok) return autonomy;

    if ((await threadOrg(ctx, threadId)) !== orgId) return err('out_of_scope');
    const access = await ctx.deps.requireThreadAccess(userId, threadId);
    if (!access.ok) return err('forbidden');

    // Relecture I2 : un seul chemin pour la nouvelle pose après réinitialisation (route S
    // `…/key-envelope/repose`) ; ici, seulement des ThreadKey jamais réinitialisées de CETTE délégation.
    const creatorId = `rt1:${conv.delegationId}`;
    const creators = [creatorId];
    const keys = await ctx.db.threadKey.findMany({ where: { threadId, creatorId, envelopeResetAt: null }, select: { commitment: true, signature: true } });
    if (!keys.length) return err('forbidden');
    const sameEnvelope = (k: { commitment: string | null; signature: string | null }) =>
        k.commitment === body.commitment && k.signature === body.signature;
    const unset = (k: { commitment: string | null; signature: string | null }) => k.commitment === null && k.signature === null;
    if (keys.some((k) => !unset(k) && !sameEnvelope(k))) return err('envelope_exists');

    const runtime = await ctx.db.aiRuntime.findUnique({ where: { id: runtimeId }, select: { cskPublicKey: true } });
    const bytes = rt1EnvelopeBytes(body.ctx, body.version, body.commitment, conv.delegationId);
    if (!runtime || !verifyRt1Envelope(runtime.cskPublicKey, bytes, body.signature)) return err('invalid_body');

    const { count } = await ctx.db.threadKey.updateMany({
        where: { threadId, creatorId: { in: creators }, envelopeResetAt: null, commitment: null, signature: null },
        data: { commitment: body.commitment, signature: body.signature, envelopeDelegationId: conv.delegationId },
    });
    // Course perdue contre une autre pose (ou une réinitialisation) : relire.
    if (count < keys.length) {
        const after = await ctx.db.threadKey.findMany({ where: { threadId, creatorId: { in: creators }, envelopeResetAt: null }, select: { commitment: true, signature: true } });
        if (after.some((k) => !sameEnvelope(k))) return err('envelope_exists');
    }
    return ok({ threadId, updated: count });
}

// ---------------------------------------------------------------------------
// Nouvelle pose après une réinitialisation (00 §6 Q21, relecture L03d I2) — route S seule
// ---------------------------------------------------------------------------

/**
 * `POST /e2ee/threads/:threadId/key-envelope/repose` : la trame `thread.envelope_reset` arrive hors de
 * toute conversation ; la repose ne doit donc dépendre ni d'une autorisation de session, ni d'un bail,
 * ni de la politique D5 (sinon le salon resterait sans enveloppe). Elle n'a besoin que de :
 *   - la signature du runtime (canal) ;
 *   - `delegationId` = délégation ACTIVE et non expirée de ce runtime, dans son org (`not_found`) ;
 *   - salon de l'org (`out_of_scope`), utilisateur de la délégation non banni et ayant accès au salon
 *     MAINTENANT (`forbidden`) ;
 *   - ThreadKey RÉINITIALISÉES (`envelopeResetAt` non nul) dont `creatorId` est une délégation du MÊME
 *     utilisateur vers CE runtime dans CETTE org (`forbidden` sinon : jamais réinitialisé, autre
 *     utilisateur, autre runtime) ;
 *   - signature `csk` sur les octets de 03 §10 avec `delegationId` (`invalid_body`).
 * Écriture conditionnée (`commitment` et `signature` nuls) : `envelopeDelegationId = delegationId`,
 * `creatorId` inchangé (relecture I3). Même enveloppe déjà posée → `updated: 0` ; autre → `envelope_exists`.
 * Le runtime, qui ne fait pas confiance au serveur, vérifie AVANT de signer qu'il a lui-même créé ce
 * salon et qu'il en détient la clé (§14.8 de la spec).
 */
export const runtimeReposeEnvelopeSchema = z
    .object({
        delegationId: idSchema,
        ctx: z.string().max(80),
        version: z.number().int(),
        commitment: commitmentSchema,
        signature: rtSignatureSchema,
    })
    .strict();
export type RuntimeReposeEnvelopeBody = z.infer<typeof runtimeReposeEnvelopeSchema>;

export async function reposeRuntimeThreadEnvelope(
    ctx: ServiceCtx,
    rt: { runtimeId: string; orgId: string },
    threadId: string,
    body: RuntimeReposeEnvelopeBody,
): Promise<Result<{ threadId: string; updated: number }>> {
    if (body.ctx !== `thread:${threadId}` || body.version !== THREAD_KEY_VERSION) return err('invalid_body');
    const delegation = await ctx.db.aiRuntimeDelegation.findFirst({
        where: { id: body.delegationId, runtimeId: rt.runtimeId, orgId: rt.orgId, status: 'active', expiresAt: { gt: ctx.now } },
        select: { id: true, userId: true, mandateVersion: true, mode: true },
    });
    if (!delegation) return err('not_found');
    // 12 §10.4 : la repose exige une délégation `auto` autorisée par la politique de l'org.
    if (!isAutoDelegation(delegation)) return err('autonomy_required');
    if (!(await isAutonomyPermitted(ctx, rt.orgId, delegation.userId))) return err('feature_not_allowed');
    if ((await threadOrg(ctx, threadId)) !== rt.orgId) return err('out_of_scope');
    const user = await ctx.db.user.findUnique({ where: { id: delegation.userId }, select: { bannedAt: true } });
    if (!user || user.bannedAt) return err('forbidden');
    if (!(await ctx.deps.requireThreadAccess(delegation.userId, threadId)).ok) return err('forbidden');

    const rt1 = await ctx.db.threadKey.findMany({
        where: { threadId, creatorId: { startsWith: 'rt1:' } },
        select: { creatorId: true, commitment: true, signature: true, envelopeResetAt: true },
    });
    const ids = [...new Set(rt1.map((k) => String(k.creatorId).slice(4)))];
    const mine = ids.length
        ? await ctx.db.aiRuntimeDelegation.findMany({
            where: { id: { in: ids }, userId: delegation.userId, runtimeId: rt.runtimeId, orgId: rt.orgId },
            select: { id: true },
        })
        : [];
    const creators = mine.map((d) => `rt1:${d.id}`);
    const keys = rt1.filter((k) => creators.includes(String(k.creatorId)) && k.envelopeResetAt !== null);
    if (!keys.length) return err('forbidden');
    const same = (k: { commitment: string | null; signature: string | null }) => k.commitment === body.commitment && k.signature === body.signature;
    if (keys.some((k) => (k.commitment !== null || k.signature !== null) && !same(k))) return err('envelope_exists');

    const runtime = await ctx.db.aiRuntime.findUnique({ where: { id: rt.runtimeId }, select: { cskPublicKey: true } });
    const bytes = rt1EnvelopeBytes(body.ctx, body.version, body.commitment, delegation.id);
    if (!runtime || !verifyRt1Envelope(runtime.cskPublicKey, bytes, body.signature)) return err('invalid_body');

    const where = { threadId, creatorId: { in: creators }, envelopeResetAt: { not: null } };
    const count = await ctx.db.$transaction(async (tx) => {
        const { count: n } = await tx.threadKey.updateMany({
            where: { ...where, commitment: null, signature: null },
            data: { commitment: body.commitment, signature: body.signature, envelopeDelegationId: delegation.id },
        });
        // Évènement persistant de la nouvelle pose (relecture M4), sans contenu.
        if (n > 0) {
            await tx.aiThreadEnvelopeEvent.create({
                data: { threadId, orgId: rt.orgId, type: 'repose', actor: 'runtime', actorId: rt.runtimeId, delegationId: delegation.id, keys: n },
            });
        }
        return n;
    });
    if (count < keys.length) {
        const after = await ctx.db.threadKey.findMany({ where, select: { commitment: true, signature: true } });
        if (after.some((k) => !same(k))) return err('envelope_exists');
    }
    return ok({ threadId, updated: count });
}
