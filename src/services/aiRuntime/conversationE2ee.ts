import { z } from 'zod';
import { createThreadSchema } from '@/validators/index.js';
import type { Thread } from '@/types/types.js';
import type { TransferTicket } from '@/cdn/cdnTransfers.js';
import { err, ok, type L03ErrorCode, type Result, type ServiceCtx } from './conversationResult.js';
import type { AuthorizedConversation } from './conversationLease.js';
import { checkToolGate } from './conversationTools.js';
import { formatIntSchema, idSchema } from './conversationValidation.js';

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
    createdAt: string;
    updatedAt: string;
}

export async function readThreadMessages(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    threadId: string,
    before: string | undefined,
    limit: number,
): Promise<Result<{ messages: RuntimeThreadMessage[] }>> {
    const { userId, orgId } = conv.session;
    if ((await threadOrg(ctx, threadId)) !== orgId) return err('out_of_scope');
    const access = await ctx.deps.requireThreadAccess(userId, threadId);
    if (!access.ok || !access.perm.permissions['READ']) return err('forbidden');
    if (!(await hasEntry(ctx, conv.delegationId, 'thread', threadId))) return err('key_not_delegated');

    let createdBefore: Date | undefined;
    if (before) {
        const m = await ctx.db.message.findFirst({ where: { id: before, threadId }, select: { createdAt: true } });
        if (!m) return err('invalid_body');
        createdBefore = m.createdAt;
    }
    const rows = await ctx.db.message.findMany({
        where: { threadId, ...(createdBefore ? { createdAt: { lt: createdBefore } } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        select: {
            id: true, threadId: true, senderId: true, content: true, nonce: true, iv: true, replyToId: true,
            edited: true, createdAt: true, updatedAt: true,
        },
    });
    return ok({
        messages: rows.reverse().map((m) => ({
            id: m.id,
            threadId: m.threadId,
            senderId: m.senderId,
            content: m.content,
            nonce: m.nonce,
            iv: m.iv ?? null,
            replyToId: m.replyToId ?? null,
            edited: !!m.edited,
            createdAt: m.createdAt.toISOString(),
            updatedAt: m.updatedAt.toISOString(),
        })),
    });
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

/** Clés publiques (RSA, signature) des membres de l'org, pour sceller une nouvelle clé. */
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

/** Engagement FC4 (SHA-256, b64) et signature ECDSA P-256 P1363 (64 octets, b64) : 03 §10. */
const commitmentSchema = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const rtSignatureSchema = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);

/**
 * Corps de `POST /e2ee/threads` : champs de `createThreadSchema` (validators/index.ts) + `spaceId?`
 * + `leaseEpoch`. Strict : aucun champ inconnu (en particulier aucun `creatorId`, toujours posé par
 * l'API = `rt1:<delegationId>` de l'autorisation). Enveloppe rt1 (03 §10) : `commitment` et
 * `signature` ensemble ou pas du tout, au format de keyPinning/keyEnvelope.
 */
export const runtimeCreateThreadSchema = createThreadSchema
    .extend({
        spaceId: idSchema.optional(),
        leaseEpoch: formatIntSchema,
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
    const gate = await checkToolGate(ctx, orgId, RUNTIME_THREAD_TOOL, { sessionId: conv.session.id, runtimeId, leaseEpoch: body.leaseEpoch });
    if (!gate.ok) return gate;

    const { spaceId, leaseEpoch: _leaseEpoch, ...fields } = body;
    if (spaceId !== undefined) {
        // Espace d'une autre org, ou inexistant : même réponse (sans confirmer son existence).
        const space = await ctx.db.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } });
        if (!space || space.orgId !== orgId) return err('out_of_scope');
    }
    const target = spaceId !== undefined ? { kind: 'space' as const, spaceId } : { kind: 'org' as const, orgId };
    const created = await ctx.deps.createThread({ userId, keyCreatorId: `rt1:${conv.delegationId}` }, target, fields);
    if (!created.ok) return err(channelCodeForStatus(created.status));
    return ok(created.data.thread);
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
    const gate = await checkToolGate(ctx, orgId, RUNTIME_UPLOAD_TOOL, { sessionId: conv.session.id, runtimeId, leaseEpoch: body.leaseEpoch });
    if (!gate.ok) return gate;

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

    const { leaseEpoch: _leaseEpoch, orgId: _orgId, ...content } = body;
    const opened = await ctx.deps.openUploadTransfer(userId, { ...content, orgId });
    if (!opened.ok) return err(channelCodeForStatus(opened.status));
    return ok(opened.ticket);
}
