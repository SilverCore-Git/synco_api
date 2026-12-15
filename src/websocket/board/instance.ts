import { randomUUID } from 'crypto';
import { prisma } from '@/lib/prisma.js';
import { canAccessStoredFile, canWriteStoredFile } from '@/cdn/fileAccess.js';
import { BoardHub, type BoardAccess } from './boardHub.js';
import { isWhiteboardModuleOnForOrg } from '@/middleware/whiteboardModule.js';

/**
 * Accès à un tableau : les règles des fichiers (canAccessStoredFile en lecture, canWriteStoredFile en écriture),
 * sans règle parallèle. Périmètre v1 : fichiers de space et pièces jointes de salon. Les MP (leur clé fonctionne
 * autrement), le support et les fichiers sans conteneur sont hors périmètre (`null`). Module « Tableau blanc » éteint
 * dans l'org du fichier : aucun accès (la revérification périodique expulse alors les participants déjà présents).
 */
export async function resolveBoardAccess(userId: string, fileId: string): Promise<BoardAccess | null> {
    const file = await prisma.storedFile.findUnique({
        where: { id: fileId },
        select: { id: true, ownerId: true, workspaceId: true, orgId: true, messageId: true, dmMessageId: true, taskId: true, folderId: true, supportMessageId: true },
    });
    if (!file || file.dmMessageId || file.supportMessageId) return null;
    let threadId: string | null = null;
    let threadOrgId: string | null = null;
    if (file.messageId) {
        const message = await prisma.message.findUnique({
            where: { id: file.messageId },
            select: { threadId: true, thread: { select: { organizationId: true, workspace: { select: { orgId: true } } } } },
        });
        threadId = message?.threadId ?? null;
        threadOrgId = message?.thread?.organizationId ?? message?.thread?.workspace?.orgId ?? null;
    }
    if (!file.workspaceId && !threadId) return null;
    const orgId = file.orgId
        ?? (file.workspaceId ? (await prisma.workSpace.findUnique({ where: { id: file.workspaceId }, select: { orgId: true } }))?.orgId : null)
        ?? threadOrgId;
    if (!orgId || !(await isWhiteboardModuleOnForOrg(orgId))) return { read: false, write: false, spaceId: file.workspaceId, threadId };
    const read = await canAccessStoredFile(userId, file, 'READ');
    const write = read && await canWriteStoredFile(userId, file);
    return { read, write, spaceId: file.workspaceId, threadId };
}

export const boardHub = new BoardHub({
    resolveAccess: resolveBoardAccess,
    newSessionId: () => randomUUID(),
    now: () => Date.now(),
});
