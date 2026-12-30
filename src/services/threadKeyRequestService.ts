import { prisma } from '@/lib/prisma.js';
import { requireThreadAccess } from '@/utils/access.js';
import { excludedFromNewKeys } from '@/services/keyRotation/newKeyRecipients.js';

/**
 * Demandes de clé de salon en attente (modèle ThreadKeyRequest).
 *
 * Un membre sans copie de la clé d'un salon (après une réinitialisation du chiffrement) la demande ; un
 * détenteur la scelle pour la clé publique qu'IL a épinglée pour ce membre (côté client, jamais une clé
 * fournie par l'API). Avant, la demande n'était transmise qu'aux détenteurs connectés à cet instant, puis
 * oubliée. Elle est désormais gardée jusqu'à ce qu'une copie soit écrite.
 *
 * Rien de secret n'est stocké : (salon, demandeur, date), que l'API connaît déjà (membres du salon moins
 * détenteurs d'une copie). Une demande n'existe que pour un salon auquel le demandeur a accès.
 */

/** Au-delà, une demande est oubliée : le membre la refait en rouvrant le salon. */
export const KEY_REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Demandes renvoyées par page à un détenteur. */
export const KEY_REQUEST_PAGE = 50;

const cutoff = (now = Date.now()) => new Date(now - KEY_REQUEST_TTL_MS);

/** Enregistre (ou rafraîchit) la demande d'un membre qui a accès au salon et n'en a pas la clé. */
export async function recordKeyRequest(threadId: string, requesterId: string): Promise<void> {
    await prisma.threadKeyRequest.upsert({
        where: { threadId_requesterId: { threadId, requesterId } },
        create: { threadId, requesterId },
        update: { createdAt: new Date() },
    });
}

/**
 * Réinitialisation du chiffrement : une demande par salon dont la copie vient d'être supprimée, pour que
 * les clés reviennent sans devoir rouvrir chaque salon. À appeler avec les salons lus AVANT la suppression.
 */
export function resetKeyRequestsData(requesterId: string, threadIds: string[]) {
    return prisma.threadKeyRequest.createMany({
        data: [...new Set(threadIds)].map((threadId) => ({ threadId, requesterId })),
        skipDuplicates: true,
    });
}

/** La copie du demandeur existe : sa demande est close. Renvoie vrai si une demande existait. */
export async function resolveKeyRequest(threadId: string, requesterId: string): Promise<boolean> {
    const { count } = await prisma.threadKeyRequest.deleteMany({ where: { threadId, requesterId } });
    return count > 0;
}

export interface PendingKeyRequest {
    threadId: string;
    requesterId: string;
    /** Clé publique ENREGISTRÉE du demandeur : le client la compare à son épingle, il ne la croit jamais. */
    publicKey: string;
    /** Curseur de la page suivante. */
    cursor: string;
}

const encodeCursor = (r: { threadId: string; requesterId: string }) => `${r.threadId}:${r.requesterId}`;

/**
 * Demandes que `holderId` peut servir : salons dont il a une copie, demandeur encore sans copie et
 * toujours autorisé. Les demandes devenues inutiles (copie obtenue ailleurs, accès perdu, expirées) sont
 * supprimées au passage. Pagination par curseur (ordre threadId, requesterId) : une demande que le client
 * choisit de ne pas servir (clé non vérifiée) ne revient pas en boucle dans la même passe.
 */
export async function listPendingForHolder(holderId: string, after?: string): Promise<{ requests: PendingKeyRequest[]; next: string | null }> {
    await prisma.threadKeyRequest.deleteMany({ where: { createdAt: { lt: cutoff() } } });

    const [afterThread, afterRequester] = typeof after === 'string' && after.includes(':') ? after.split(':', 2) : [undefined, undefined];
    const rows = await prisma.threadKeyRequest.findMany({
        where: {
            requesterId: { not: holderId },
            thread: { e2eeKeys: { some: { userId: holderId } } },
            ...(afterThread && afterRequester ? {
                OR: [
                    { threadId: { gt: afterThread } },
                    { threadId: afterThread, requesterId: { gt: afterRequester } },
                ],
            } : {}),
        },
        orderBy: [{ threadId: 'asc' }, { requesterId: 'asc' }],
        take: KEY_REQUEST_PAGE,
        select: { threadId: true, requesterId: true },
    });
    if (rows.length === 0) return { requests: [], next: null };
    const next = rows.length === KEY_REQUEST_PAGE ? encodeCursor(rows[rows.length - 1]!) : null;

    // Copie déjà obtenue (par cette voie ou une autre : lots, rotation…) : demande close.
    const served = await prisma.threadKey.findMany({
        where: { OR: rows.map((r) => ({ threadId: r.threadId, userId: r.requesterId })) },
        select: { threadId: true, userId: true },
    });
    const servedSet = new Set(served.map((k) => `${k.threadId}:${k.userId}`));

    const live: typeof rows = [];
    const stale: typeof rows = [];
    for (const r of rows) {
        if (servedSet.has(encodeCursor(r))) { stale.push(r); continue; }
        const access = await requireThreadAccess(r.requesterId, r.threadId);
        (access.ok ? live : stale).push(r);
    }
    if (stale.length) {
        await prisma.threadKeyRequest.deleteMany({ where: { OR: stale.map((r) => ({ threadId: r.threadId, requesterId: r.requesterId })) } });
    }

    const keys = await prisma.user.findMany({
        where: { id: { in: [...new Set(live.map((r) => r.requesterId))] } },
        select: { id: true, publicKey: true },
    });
    const keyOf = new Map(keys.map((u) => [u.id, u.publicKey]));
    // Échéance v5 (D11) : une copie pour un compte qui n'a pas migré serait refusée ; sa demande attend sa migration.
    for (const userId of await excludedFromNewKeys(prisma, [...keyOf.keys()])) keyOf.delete(userId);
    const requests = live.flatMap((r) => {
        const publicKey = keyOf.get(r.requesterId);
        return publicKey ? [{ threadId: r.threadId, requesterId: r.requesterId, publicKey, cursor: encodeCursor(r) }] : [];
    });
    return { requests, next };
}
