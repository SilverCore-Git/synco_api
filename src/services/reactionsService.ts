import { prisma } from '@/lib/prisma.js';
import { requireThreadAccess } from '@/utils/access.js';
import { io } from '@/websocket/ws.js';
import { reactionSchema } from '@/validators/index.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

/**
 * Réactions aux messages de salon et aux MP (routes/reactions.ts, socket reactions.ts, outils de l'agent L15f).
 * Mêmes règles partout : réagir dans un salon exige l'accès au salon (`requireThreadAccess`, audits P6, P24) ;
 * réagir à un MP exige d'en être l'expéditeur ou le destinataire. Un message introuvable et un accès refusé
 * répondent de la même façon (403), comme la route.
 */

const userSelect = { id: true, name: true, avatarUrl: true } as const;

export type ReactionUser = { id: string; name: string; avatarUrl: string | null };
export type GroupedReactions = Record<string, { count: number; users: ReactionUser[] }>;

export function groupReactions(reactions: ReadonlyArray<{ emoji: string; user: ReactionUser }>): GroupedReactions {
    const out: GroupedReactions = {};
    for (const r of reactions) {
        const g = out[r.emoji] ?? (out[r.emoji] = { count: 0, users: [] });
        g.count++;
        g.users.push(r.user);
    }
    return out;
}

/** Salon du message si l'utilisateur y a accès ; `null` sinon (message absent compris). */
export async function messageThreadIfAccessible(userId: string, messageId: string): Promise<string | null> {
    const message = await prisma.message.findUnique({ where: { id: messageId }, select: { threadId: true } });
    if (!message) return null;
    const access = await requireThreadAccess(userId, message.threadId);
    return access.ok ? message.threadId : null;
}

export async function canAccessMessageThread(userId: string, messageId: string): Promise<boolean> {
    return (await messageThreadIfAccessible(userId, messageId)) !== null;
}

/** Participants du MP si l'utilisateur en est l'expéditeur ou le destinataire ; `null` sinon. */
export async function dmParticipantsIfAccessible(userId: string, dmMessageId: string): Promise<{ senderId: string; recipientId: string } | null> {
    const dm = await prisma.dMMessage.findUnique({ where: { id: dmMessageId }, select: { senderId: true, recipientId: true } });
    if (!dm) return null;
    return dm.senderId === userId || dm.recipientId === userId ? dm : null;
}

export async function canAccessDmMessage(userId: string, dmMessageId: string): Promise<boolean> {
    return (await dmParticipantsIfAccessible(userId, dmMessageId)) !== null;
}

/** Salle socket d'un MP (même format que websocket/routes/dm.ts). */
export const dmRoomOf = (a: string, b: string): string => `dm:${[a, b].sort().join('_')}`;

export async function groupedMessageReactions(messageId: string): Promise<GroupedReactions> {
    return groupReactions(await prisma.messageReaction.findMany({ where: { messageId }, include: { user: { select: userSelect } } }));
}

export async function groupedDmReactions(dmMessageId: string): Promise<GroupedReactions> {
    return groupReactions(await prisma.dMMessageReaction.findMany({ where: { dmMessageId }, include: { user: { select: userSelect } } }));
}

export type ReactionTarget = 'message' | 'dm';

export interface ReactionChange {
    action: 'added' | 'removed' | 'unchanged';
    emoji: string;
    reactions: GroupedReactions;
}

const emojiOk = (emoji: string): boolean => reactionSchema.safeParse({ emoji }).success;

/** Diffuse l'état des réactions comme le socket (`message-reaction-updated`, `dm-reaction-updated`). */
function broadcast(target: ReactionTarget, room: string, id: string, reactions: GroupedReactions): void {
    if (target === 'message') io.to(room).emit('message-reaction-updated', { messageId: id, reactions });
    else io.to(room).emit('dm-reaction-updated', { dmMessageId: id, reactions });
}

/** Salle de diffusion si l'utilisateur peut réagir ; `null` sinon. */
async function roomIfAccessible(target: ReactionTarget, userId: string, id: string): Promise<string | null> {
    if (target === 'message') {
        const threadId = await messageThreadIfAccessible(userId, id);
        return threadId ? `thread:${threadId}` : null;
    }
    const dm = await dmParticipantsIfAccessible(userId, id);
    return dm ? dmRoomOf(dm.senderId, dm.recipientId) : null;
}

async function findOwnReaction(target: ReactionTarget, userId: string, id: string, emoji: string): Promise<{ id: string } | null> {
    return target === 'message'
        ? prisma.messageReaction.findUnique({ where: { messageId_userId_emoji: { messageId: id, userId, emoji } }, select: { id: true } })
        : prisma.dMMessageReaction.findUnique({ where: { dmMessageId_userId_emoji: { dmMessageId: id, userId, emoji } }, select: { id: true } });
}

const grouped = (target: ReactionTarget, id: string) => (target === 'message' ? groupedMessageReactions(id) : groupedDmReactions(id));

/**
 * Ajoute une réaction (outil `add_reaction`) : jamais de bascule, une réaction déjà posée reste (`unchanged`). Droit
 * contrôlé avant tout test sur la réaction ; diffusion socket comme le geste de l'app.
 */
export async function addReaction(target: ReactionTarget, userId: string, id: string, emoji: string): Promise<ServiceResult<ReactionChange>> {
    if (!emojiOk(emoji)) return fail(400, 'Emoji invalide');
    const room = await roomIfAccessible(target, userId, id);
    if (!room) return fail(403, 'Forbidden');
    if (await findOwnReaction(target, userId, id, emoji)) return ok({ action: 'unchanged', emoji, reactions: await grouped(target, id) });
    if (target === 'message') await prisma.messageReaction.create({ data: { messageId: id, userId, emoji } });
    else await prisma.dMMessageReaction.create({ data: { dmMessageId: id, userId, emoji } });
    const reactions = await grouped(target, id);
    broadcast(target, room, id, reactions);
    return ok({ action: 'added', emoji, reactions });
}

/** Retire SA réaction (outil `remove_reaction`, route DELETE) ; 404 si elle n'existe pas. */
export async function removeReaction(target: ReactionTarget, userId: string, id: string, emoji: string): Promise<ServiceResult<ReactionChange>> {
    if (!emojiOk(emoji)) return fail(400, 'Emoji invalide');
    const room = await roomIfAccessible(target, userId, id);
    if (!room) return fail(403, 'Forbidden');
    const own = await findOwnReaction(target, userId, id, emoji);
    if (!own) return fail(404, 'Reaction not found');
    if (target === 'message') await prisma.messageReaction.delete({ where: { id: own.id } });
    else await prisma.dMMessageReaction.delete({ where: { id: own.id } });
    const reactions = await grouped(target, id);
    broadcast(target, room, id, reactions);
    return ok({ action: 'removed', emoji, reactions });
}

/** Réactions d'un message (outil `list_reactions`, route GET). */
export async function listReactions(target: ReactionTarget, userId: string, id: string): Promise<ServiceResult<GroupedReactions>> {
    if (!(await roomIfAccessible(target, userId, id))) return fail(403, 'Forbidden');
    return ok(await grouped(target, id));
}

/** Garde des outils : le message de salon appartient à l'org de la conversation (sinon même refus que l'accès). */
export async function ensureMessageInOrg(orgId: string, messageId: string): Promise<ServiceResult<null>> {
    const m = await prisma.message.findFirst({
        where: { id: messageId, thread: { OR: [{ organizationId: orgId }, { workspace: { orgId } }] } },
        select: { id: true },
    });
    return m ? ok(null) : fail(403, 'Forbidden');
}
