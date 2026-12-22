import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';
import { requireThreadAccess } from '@/utils/access.js';
import { inGuardedWrite } from '@/services/keyRotation/keyRotationService.js';
import { ok, fail, type ServiceResult } from '@/services/ai/serviceResult.js';
import {
    POLL_LIMITS, isPollOpen, myVotesOf, normalizeVoteSelection, summarizePoll,
    type PollKind, type PollPublicState, type PollRow, type PollViewerState,
} from './pollLogic.js';

/**
 * Sondages : lecture, vote, option « Autre », clôture (sockets `poll:*`, websocket/routes/polls.ts).
 *
 * Droits : ceux du message porteur. Salon : accès au salon et READ pour lire et voter (comme une réaction),
 * WRITE en plus pour ajouter une option (c'est du texte publié). MP : les deux participants.
 * Chaque changement est diffusé (`poll:updated`, état public) dans la salle socket du message, regroupé par
 * sondage sur BROADCAST_DELAY_MS : un vote massif dans un salon de 1000 membres ne fait pas 1000 diffusions.
 */

const BROADCAST_DELAY_MS = 250;

const pollSelect = {
    id: true, messageId: true, dmMessageId: true, creatorId: true,
    anonymous: true, multipleChoice: true, allowOther: true,
    endsAt: true, closedAt: true, createdAt: true,
} as const;

interface PollTarget {
    poll: PollRow;
    /** Salle socket où diffuser. */
    room: string;
    /** Salon porteur (clé et rotation) ; null pour un MP. */
    threadId: string | null;
    /** Peut publier une option « Autre ». */
    canWrite: boolean;
}

const dmRoom = (a: string, b: string) => `dm:${[a, b].sort().join('_')}`;

async function loadTarget(userId: string, kind: PollKind, messageId: unknown): Promise<ServiceResult<PollTarget>> {
    if (typeof messageId !== 'string' || !messageId) return fail(400, 'Sondage introuvable.');

    if (kind === 'thread') {
        const message = await prisma.message.findUnique({
            where: { id: messageId },
            select: { threadId: true, poll: { select: pollSelect } },
        });
        if (!message?.poll) return fail(404, 'Sondage introuvable.');
        // 404 plutôt que 403 : ne pas confirmer l'existence du message d'un salon inaccessible.
        const access = await requireThreadAccess(userId, message.threadId);
        if (!access.ok || !access.perm.permissions['READ']) return fail(404, 'Sondage introuvable.');
        return ok({
            poll: message.poll,
            room: `thread:${message.threadId}`,
            threadId: message.threadId,
            canWrite: !!access.perm.permissions['WRITE'],
        });
    }

    const dm = await prisma.dMMessage.findUnique({
        where: { id: messageId },
        select: { senderId: true, recipientId: true, poll: { select: pollSelect } },
    });
    if (!dm?.poll || (dm.senderId !== userId && dm.recipientId !== userId)) return fail(404, 'Sondage introuvable.');
    return ok({ poll: dm.poll, room: dmRoom(dm.senderId, dm.recipientId), threadId: null, canWrite: true });
}

async function readState(poll: PollRow): Promise<{ state: PollPublicState; votes: Array<{ optionId: string; userId: string; createdAt: Date }> }> {
    const [options, votes] = await Promise.all([
        prisma.pollOption.findMany({
            where: { pollId: poll.id },
            select: { id: true, label: true, iv: true, keyVersion: true, isOther: true, position: true },
            orderBy: { position: 'asc' },
        }),
        prisma.pollVote.findMany({ where: { pollId: poll.id }, select: { optionId: true, userId: true, createdAt: true } }),
    ]);
    return { state: summarizePoll(poll, options, votes), votes };
}

async function viewerState(poll: PollRow, userId: string): Promise<PollViewerState> {
    const { state, votes } = await readState(poll);
    return { ...state, myVotes: myVotesOf(votes, userId) };
}

const pendingBroadcasts = new Map<string, ReturnType<typeof setTimeout>>();

/** Diffuse l'état public du sondage dans sa salle, au plus une fois par BROADCAST_DELAY_MS. */
function scheduleBroadcast(target: PollTarget): void {
    const key = target.poll.id;
    if (pendingBroadcasts.has(key)) return;
    pendingBroadcasts.set(key, setTimeout(async () => {
        pendingBroadcasts.delete(key);
        try {
            // Relu au moment de diffuser : clôture et votes arrivés pendant l'attente compris.
            const poll = await prisma.poll.findUnique({ where: { id: key }, select: pollSelect });
            if (!poll) return;
            const { state } = await readState(poll);
            io.to(target.room).emit('poll:updated', state);
        } catch (err) {
            console.error('[polls] diffusion', err);
        }
    }, BROADCAST_DELAY_MS));
}

/** Ses propres votes changent sur ses autres appareils (la diffusion publique ne les porte pas). */
function emitMyVotes(userId: string, poll: PollRow, myVotes: string[]): void {
    io.to(`user:${userId}`).emit('poll:my-votes', {
        kind: poll.messageId ? 'thread' : 'dm',
        messageId: poll.messageId ?? poll.dmMessageId,
        myVotes,
    });
}

export async function getPoll(userId: string, kind: PollKind, messageId: unknown): Promise<ServiceResult<PollViewerState & { canAddOption: boolean }>> {
    const target = await loadTarget(userId, kind, messageId);
    if (!target.ok) return target;
    const state = await viewerState(target.data.poll, userId);
    return ok({ ...state, canAddOption: target.data.canWrite });
}

/** Remplace le choix du votant par `optionIds` (vide : retire son vote). */
export async function castVote(userId: string, kind: PollKind, messageId: unknown, optionIds: unknown): Promise<ServiceResult<PollViewerState>> {
    const target = await loadTarget(userId, kind, messageId);
    if (!target.ok) return target;
    const { poll } = target.data;
    if (!isPollOpen(poll)) return fail(409, 'Ce sondage est terminé.');

    const options = await prisma.pollOption.findMany({ where: { pollId: poll.id }, select: { id: true } });
    const selection = normalizeVoteSelection(optionIds, poll.multipleChoice, new Set(options.map(o => o.id)));
    if (!selection.ok) return fail(400, selection.error);

    await prisma.$transaction([
        prisma.pollVote.deleteMany({ where: { pollId: poll.id, userId } }),
        prisma.pollVote.createMany({ data: selection.data.map(optionId => ({ pollId: poll.id, optionId, userId })) }),
    ]);

    const state = await viewerState(poll, userId);
    emitMyVotes(userId, poll, state.myVotes);
    scheduleBroadcast(target.data);
    return ok(state);
}

export interface OtherOptionInput { label: unknown; iv: unknown; keyVersion?: unknown }

/**
 * Option « Autre » : le libellé est chiffré par le client (clé du salon à sa version courante, ou clé AES du MP).
 * L'auteur vote d'office pour elle (en plus de ses choix en vote multiple, à la place sinon).
 */
export async function addOtherOption(userId: string, kind: PollKind, messageId: unknown, input: OtherOptionInput): Promise<ServiceResult<PollViewerState>> {
    const target = await loadTarget(userId, kind, messageId);
    if (!target.ok) return target;
    const { poll, threadId, canWrite } = target.data;
    if (!poll.allowOther) return fail(403, 'Ce sondage n\'accepte pas d\'autres options.');
    if (!canWrite) return fail(403, 'Vous n\'avez pas la permission d\'écrire ici.');
    if (!isPollOpen(poll)) return fail(409, 'Ce sondage est terminé.');
    const { label, iv } = input;
    if (typeof label !== 'string' || !label || label.length > POLL_LIMITS.maxLabelLength
        || typeof iv !== 'string' || !iv || iv.length > POLL_LIMITS.maxIvLength) return fail(400, 'Option invalide.');

    type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
    const write = async (tx: Tx, keyVersion: number | null): Promise<'full' | 'ok'> => {
        const count = await tx.pollOption.count({ where: { pollId: poll.id } });
        if (count >= POLL_LIMITS.maxTotalOptions) return 'full';
        const option = await tx.pollOption.create({
            data: { pollId: poll.id, label, iv, keyVersion, authorId: userId, isOther: true, position: count },
            select: { id: true },
        });
        if (!poll.multipleChoice) await tx.pollVote.deleteMany({ where: { pollId: poll.id, userId } });
        await tx.pollVote.create({ data: { pollId: poll.id, optionId: option.id, userId } });
        return 'ok';
    };

    let outcome: 'full' | 'ok';
    if (threadId) {
        // Même garde de rotation qu'un message (14 §4.2) : jamais de texte sous une clé à renouveler ou retirée.
        const written = await inGuardedWrite('thread', threadId, input.keyVersion, (tx, version) => write(tx, version === 1 ? null : version));
        if (!written.ok) return fail(written.status, written.error);
        outcome = written.value;
    } else {
        outcome = await prisma.$transaction((tx) => write(tx, null));
    }
    if (outcome === 'full') return fail(409, `Ce sondage a déjà ${POLL_LIMITS.maxTotalOptions} options.`);

    const state = await viewerState(poll, userId);
    emitMyVotes(userId, poll, state.myVotes);
    scheduleBroadcast(target.data);
    return ok(state);
}

/** Clôture anticipée, par l'auteur seulement. */
export async function closePoll(userId: string, kind: PollKind, messageId: unknown): Promise<ServiceResult<PollViewerState>> {
    const target = await loadTarget(userId, kind, messageId);
    if (!target.ok) return target;
    const { poll } = target.data;
    if (poll.creatorId !== userId) return fail(403, 'Seul l\'auteur peut clore ce sondage.');
    if (!isPollOpen(poll)) return fail(409, 'Ce sondage est déjà terminé.');
    const closed = await prisma.poll.update({ where: { id: poll.id }, data: { closedAt: new Date() }, select: pollSelect });
    scheduleBroadcast({ ...target.data, poll: closed });
    return ok(await viewerState(closed, userId));
}

/** Tous les votants d'une option (fenêtre « Voir les votants ») ; refusé pour un sondage anonyme. */
export async function listVoters(userId: string, kind: PollKind, messageId: unknown, optionId: unknown): Promise<ServiceResult<{ optionId: string; userIds: string[] }>> {
    const target = await loadTarget(userId, kind, messageId);
    if (!target.ok) return target;
    const { poll } = target.data;
    if (poll.anonymous) return fail(403, 'Ce sondage est anonyme.');
    if (typeof optionId !== 'string') return fail(400, 'Option inconnue.');
    const votes = await prisma.pollVote.findMany({
        where: { pollId: poll.id, optionId },
        select: { userId: true },
        orderBy: { createdAt: 'desc' },
    });
    return ok({ optionId, userIds: votes.map(v => v.userId) });
}
