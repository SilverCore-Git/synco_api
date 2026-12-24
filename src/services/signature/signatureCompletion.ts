import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';
import { createAndSendNotification } from '@/services/notificationService.js';

/**
 * Après la bascule vers le PDF signé d'une demande (cdnTransfers.completeReplace) : journal de
 * preuve et notification du créateur. Au mieux : le fichier est déjà enregistré, un échec ici ne
 * le défait pas. Chargé dynamiquement par cdnTransfers (le WebSocket n'est pas lié à l'import).
 */
export async function onSignedPdfStored(requestId: string): Promise<void> {
    try {
        const request = await prisma.signatureRequest.findUnique({
            where: { id: requestId },
            select: { id: true, fileId: true, orgId: true, workspaceId: true, createdById: true, signerName: true, signedBlobId: true },
        });
        if (!request) return;
        await prisma.signatureEvent.create({
            data: { fileId: request.fileId, requestId: request.id, type: 'SIGNED', signerName: request.signerName },
        });
        const notification = await createAndSendNotification({
            userId: request.createdById,
            senderId: request.createdById,
            type: 'CUSTOM',
            title: 'Document signé',
            body: `${request.signerName ?? 'Le signataire'} a signé le PDF que vous lui avez envoyé.`,
            data: { type: 'SIGNATURE_SIGNED', requestId: request.id, fileId: request.fileId, orgId: request.orgId, workspaceId: request.workspaceId },
        });
        io.to(`user:${request.createdById}`).emit('notification:push', notification);
    } catch (error) {
        console.error('[signature] après signature :', error);
    }
}
