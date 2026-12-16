import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { isSpaceMember, requireThreadAccess } from '@/utils/access.js';
import { getSupportRole } from '@/services/supportService.js';
import { transcriptFoldersDeniedTo, type TranscriptAccessDb } from '@/services/callTranscripts/transcriptFolderAccess.js';

/** Lire, ou supprimer (FILE_DELETE ; MESSAGE_DELETE pour une pièce jointe). */
export type FileAction = 'READ' | 'DELETE';

export type FileScope = {
    id?: string;
    ownerId?: string | null;
    workspaceId?: string | null;
    orgId?: string | null;
    messageId?: string | null;
    // Fichier de salon rangé dans un dossier d'espace (transcription d'appel, L19a) : le droit du dossier ne suffit pas,
    // il faut aussi l'accès au salon dont la clé protège le fichier.
    threadId?: string | null;
    dmMessageId?: string | null;
    taskId?: string | null;
    folderId?: string | null;
    supportMessageId?: string | null;
};

/**
 * Pièce jointe de ticket de support (SUPPORT_FEATURE.md §2.3/§6) : accès
 * réservé au créateur du ticket (canal PUBLIC uniquement) ou à l'équipe
 * support (PUBLIC et INTERNAL) — jamais à l'organisation, jamais par simple
 * permission READ comme le reste des fichiers (un fichier de support n'a pas
 * d'orgId sur lequel accrocher une permission).
 *
 * READ est ouvert à tout ce cercle (le ticket est partagé). DELETE
 * est plus restreint : "tout le monde peut écrire dans tout ticket" ne doit
 * pas dire "n'importe qui peut supprimer la pièce jointe d'un autre" — le
 * propriétaire du fichier (déjà court-circuité par canAccessStoredFile avant
 * cet appel) ou un admin/super-admin seulement, jamais un simple modérateur
 * ni le client sur un fichier qu'il n'a pas lui-même envoyé.
 */
async function canAccessSupportFile(
    userId: string,
    supportMessageId: string,
    permission: FileAction,
): Promise<boolean> {
    const message = await prisma.supportMessage.findUnique({
        where: { id: supportMessageId },
        select: { channel: true, ticket: { select: { creatorId: true } } },
    });
    if (!message) return false;

    const role = await getSupportRole(userId);
    if (permission === 'DELETE') return role === 'admin' || role === 'superadmin';

    if (role !== null) return true; // équipe : PUBLIC + INTERNAL
    return message.channel === 'PUBLIC' && message.ticket.creatorId === userId;
}

/**
 * Frontière réelle du conteneur d'un fichier, au-delà de l'organisation.
 *
 * P7 avait confiné les fichiers d'espace à leurs membres mais laissé les
 * autres au niveau organisation : toute l'org lisait (et remplaçait) les
 * pièces jointes de DM et de salons privés (audit QI5).
 *
 * - pièce jointe de DM : expéditeur ou destinataire ;
 * - pièce jointe de message : accès au salon (privé, espace) ;
 * - pièce jointe de tâche : membre de l'espace de la tâche ;
 * - fichier d'espace : membre de l'espace ;
 * - fichier sans conteneur (pièce jointe pas encore liée à son message) :
 *   personne d'autre que son propriétaire.
 */
export async function fileContainerAllows(
    userId: string,
    file: FileScope,
    perm: { isOwner: boolean },
    transcriptDb: TranscriptAccessDb = prisma,
): Promise<boolean> {
    // Dossier de transcription d'appel : participant de la transcription, propriétaire d'org compris (revue I3).
    if (file.folderId && (await transcriptFoldersDeniedTo(transcriptDb, userId, [file.folderId])).size > 0) return false;
    if (file.dmMessageId) {
        const dm = await prisma.dMMessage.findUnique({
            where: { id: file.dmMessageId },
            select: { senderId: true, recipientId: true },
        });
        return !!dm && (dm.senderId === userId || dm.recipientId === userId);
    }
    if (file.messageId) {
        const msg = await prisma.message.findUnique({ where: { id: file.messageId }, select: { threadId: true } });
        return !!msg && (await requireThreadAccess(userId, msg.threadId)).ok;
    }
    if (file.threadId && !(await requireThreadAccess(userId, file.threadId)).ok) return false;
    if (file.taskId) {
        const task = await prisma.task.findUnique({ where: { id: file.taskId }, select: { spaceId: true, organizationId: true } });
        if (!task || task.organizationId !== file.orgId) return false;
        return !task.spaceId || await isSpaceMember(userId, task.spaceId, perm);
    }
    if (file.workspaceId) {
        return await isSpaceMember(userId, file.workspaceId, perm);
    }
    // Rangé dans un dossier d'organisation : contrôle org-level.
    return !!file.folderId;
}

/**
 * Lire ou supprimer un fichier : son propriétaire, ou un utilisateur qui a la
 * permission demandée ET accès au conteneur du fichier.
 *
 * `READ` étant accordé au niveau organisation par défaut au rôle MEMBER, le
 * seul test `perm.permissions['READ']` servait le blob quel que soit l'espace
 * (audit P7) ou la conversation (audit QI5) auquel le fichier appartenait.
 */
export async function canAccessStoredFile(
    userId: string,
    file: FileScope,
    permission: FileAction
): Promise<boolean> {
    if (file.ownerId === userId) return true;

    if (file.supportMessageId) {
        return await canAccessSupportFile(userId, file.supportMessageId, permission);
    }

    // Résolu sur le fichier lui-même (et donc son dossier) : les accès réglés
    // dans « Gérer les accès » s'appliquent au téléchargement.
    const perm = await getPermission(userId, {
        fileId: file.id,
        spaceId: file.workspaceId || undefined,
        orgId: file.orgId || undefined,
    });
    // Supprimer la pièce jointe d'un message, c'est modérer le message.
    const key = permission === 'READ' ? 'READ' : (file.messageId || file.dmMessageId ? 'MESSAGE_DELETE' : 'FILE_DELETE');
    if (!perm || !perm.permissions[key]) return false;

    return await fileContainerAllows(userId, file, perm);
}

export type FolderScope = {
    id?: string;
    ownerId?: string | null;
    workspaceId?: string | null;
    orgId?: string | null;
};

/**
 * Lire un dossier (pour le référencer, naviguer vers son contenu…) : son
 * propriétaire, ou un utilisateur qui a la permission READ ET accès à son
 * conteneur — un dossier d'espace est réservé aux membres de cet espace, un
 * dossier d'organisation (workspaceId null) au niveau organisation, comme
 * fileContainerAllows pour StoredFile.
 */
export async function canAccessFolder(
    userId: string,
    folder: FolderScope,
    permission: FileAction,
    transcriptDb: TranscriptAccessDb = prisma,
): Promise<boolean> {
    // Dossier de transcription d'appel : participant de la transcription, propriétaire d'org compris (revue I3).
    if (folder.id && (await transcriptFoldersDeniedTo(transcriptDb, userId, [folder.id])).size > 0) return false;
    if (folder.ownerId === userId) return true;

    const perm = await getPermission(userId, {
        folderId: folder.id,
        spaceId: folder.workspaceId || undefined,
        orgId: folder.orgId || undefined,
    });
    if (!perm || !perm.permissions[permission === 'READ' ? 'READ' : 'FILE_DELETE']) return false;

    if (folder.workspaceId) return await isSpaceMember(userId, folder.workspaceId, perm);
    return true; // dossier d'organisation : contrôle org-level déjà fait ci-dessus
}

/**
 * Remplacer le contenu d'un fichier : son propriétaire, ou un utilisateur
 * qui a à la fois WRITE et UPLOAD (écrire du contenu suppose les deux,
 * audit P8), et qui a accès au conteneur du fichier.
 *
 * Une pièce jointe de message ou de DM n'est pas un document collaboratif :
 * seul son auteur la remplace — n'importe quel membre de l'org détruisait
 * celles des autres (audit QI5).
 */
export async function canWriteStoredFile(userId: string, file: FileScope): Promise<boolean> {
    if (file.ownerId === userId) return true;
    if (file.messageId || file.dmMessageId || file.supportMessageId) return false;

    const perm = await getPermission(userId, {
        fileId: file.id,
        spaceId: file.workspaceId || undefined,
        orgId: file.orgId || undefined,
    });
    if (!perm || !perm.permissions['WRITE'] || !perm.permissions['UPLOAD']) return false;

    return await fileContainerAllows(userId, file, perm);
}
