import { err, ok, type Result, type ServiceCtx } from './conversationResult.js';
import type { AuthorizedConversation } from './conversationLease.js';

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
