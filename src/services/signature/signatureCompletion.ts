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
            select: {
                id: true, fileId: true, orgId: true, workspaceId: true, createdById: true, signerName: true, signerLabel: true,
                file: { select: { originalName: true } },
            },
        });
        if (!request) return;
        await prisma.signatureEvent.create({
            data: { fileId: request.fileId, requestId: request.id, type: 'SIGNED', signerName: request.signerName },
        });

        // Les autres zones demandées sur ce fichier : encore en attente, ou toutes signées.
        const now = new Date();
        const remaining = await prisma.signatureRequest.count({
            where: { fileId: request.fileId, status: 'PENDING', expiresAt: { gt: now } },
        });
        const who = request.signerName ?? request.signerLabel ?? 'Le signataire';
        const fileName = request.file.originalName;
        const body = remaining === 0
            ? `${who} a signé « ${fileName} ». Toutes les signatures demandées sont faites.`
            : `${who} a signé « ${fileName} ». Encore ${remaining} signature${remaining > 1 ? 's' : ''} en attente.`;

        const notification = await createAndSendNotification({
            userId: request.createdById,
            senderId: request.createdById,
            type: 'CUSTOM',
            title: remaining === 0 ? 'Document entièrement signé' : 'Document signé',
            body,
            data: {
                type: 'SIGNATURE_SIGNED',
                requestId: request.id,
                fileId: request.fileId,
                orgId: request.orgId,
                workspaceId: request.workspaceId,
                remaining,
                // Ouvre le PDF dans les fichiers de l'espace (SpaceFiles, ?select=).
                route: `/${request.orgId}/${request.workspaceId}/files?select=${request.fileId}`,
                actionText: 'Ouvrir le PDF',
            },
        });
        io.to(`user:${request.createdById}`).emit('notification:push', notification);
    } catch (error) {
        console.error('[signature] après signature :', error);
    }
}
