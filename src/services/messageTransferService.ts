import { prisma } from '@/lib/prisma.js';
import { requireThreadAccess } from '@/utils/access.js';

export interface TransferOriginInput {
    kind: 'thread' | 'dm';
    id: string;
}

/**
 * Valide qu'un pointeur de transfert "origine" désigne un message/DM que
 * l'émetteur peut effectivement voir, avant de le persister sur le message
 * transféré (Message.transferId/transferOriginDmMessageId côté salon,
 * DMMessage.transferId/transferOriginMessageId côté DM) — sinon un pointeur
 * forgé pourrait confirmer l'existence d'un message/salon/DM tiers à
 * quiconque clique ensuite "Voir l'original" (GET /messages/transfer-origin).
 *
 * Le contenu du message transféré ne dépend jamais de ce pointeur : il est
 * déchiffré puis rechiffré côté client avant l'envoi (voir
 * useShareReference.ts) — ce pointeur ne sert qu'à la navigation vers
 * l'original, jamais de source de vérité pour le texte. Une origine invalide
 * est donc juste écartée, jamais bloquante pour l'envoi (même philosophie
 * que referencesService.validateReferences).
 */
export async function validateTransferOrigin(
    senderId: string,
    origin: TransferOriginInput | undefined | null
): Promise<TransferOriginInput | null> {
    if (!origin || (origin.kind !== 'thread' && origin.kind !== 'dm') || !origin.id) return null;

    try {
        if (origin.kind === 'thread') {
            const message = await prisma.message.findUnique({ where: { id: origin.id }, select: { threadId: true } });
            if (!message) return null;
            return (await requireThreadAccess(senderId, message.threadId)).ok ? origin : null;
        }

        const dm = await prisma.dMMessage.findUnique({ where: { id: origin.id }, select: { senderId: true, recipientId: true } });
        if (!dm) return null;
        return (dm.senderId === senderId || dm.recipientId === senderId) ? origin : null;
    } catch (err) {
        console.error('[messageTransferService] validateTransferOrigin failed:', err);
        return null;
    }
}
