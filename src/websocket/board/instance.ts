import { randomUUID } from 'crypto';
import { prisma } from '@/lib/prisma.js';
import { canAccessStoredFile, canWriteStoredFile } from '@/cdn/fileAccess.js';
import { BoardHub, type BoardAccess } from './boardHub.js';

/**
 * Accès à un tableau : les règles des fichiers (canAccessStoredFile en lecture, canWriteStoredFile en écriture),
 * sans règle parallèle. Périmètre v1 : fichiers de space et pièces jointes de salon. Les MP (leur clé fonctionne
 * autrement), le support et les fichiers sans conteneur sont hors périmètre (`null`).
 */
export async function resolveBoardAccess(userId: string, fileId: string): Promise<BoardAccess | null> {
    const file = await prisma.storedFile.findUnique({
        where: { id: fileId },
        select: { id: true, ownerId: true, workspaceId: true, orgId: true, messageId: true, dmMessageId: true, threadId: true, taskId: true, folderId: true, supportMessageId: true },
    });
    if (!file || file.dmMessageId || file.supportMessageId) return null;
    let threadId: string | null = null;
    if (file.messageId) {
        const message = await prisma.message.findUnique({ where: { id: file.messageId }, select: { threadId: true } });
        threadId = message?.threadId ?? null;
    }
    if (!file.workspaceId && !threadId) return null;
    const read = await canAccessStoredFile(userId, file, 'READ');
    const write = read && await canWriteStoredFile(userId, file);
    return { read, write, spaceId: file.workspaceId, threadId };
}

export const boardHub = new BoardHub({
    resolveAccess: resolveBoardAccess,
    newSessionId: () => randomUUID(),
    now: () => Date.now(),
});
