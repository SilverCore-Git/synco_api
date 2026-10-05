import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { isSpaceMember } from '@/utils/access.js';
import { ensureTaskAttachmentsFolder } from './taskAttachmentFolder.js';

/**
 * Contrôles communs à tout dépôt de fichier : appliqués à l'ouverture d'un
 * transfert CDN, à son renouvellement, puis rejoués à la finalisation (les
 * droits ont pu changer pendant un long envoi).
 */

export interface UploadTargetInput {
    orgId?: string;
    workspaceId?: string;
    messageId?: string;
    dmMessageId?: string;
    folderId?: string;
    taskId?: string;
}

export type UploadTargetResult =
    | { ok: true; maxStorage: bigint; taskAttachmentFolderId?: string }
    | { ok: false; status: number; error: string };

export async function resolveUploadTarget(ownerId: string, input: UploadTargetInput): Promise<UploadTargetResult> {

    const { orgId, workspaceId, messageId, dmMessageId, folderId, taskId } = input;

    const perm = await getPermission(ownerId, { orgId, spaceId: workspaceId });
    if (!perm) {
        return { ok: false, status: 403, error: "Unauthorized" };
    }

    // La permission UPLOAD figurait au registre et dans l'UI de configuration
    // des rôles, mais n'était évaluée nulle part sur cette route : un GUEST
    // (UPLOAD: DENY) déposait des fichiers jusqu'au quota de l'organisation,
    // et tout DENY explicite posé par un administrateur restait sans effet
    // (audit P8).
    if (!perm.permissions['UPLOAD']) {
        return { ok: false, status: 403, error: "Forbidden: permission UPLOAD requise" };
    }

    // getPermission ne prouve que l'appartenance à l'org : un non-membre
    // déposait des fichiers dans un espace confidentiel (audit QI7, classe P7).
    if (workspaceId && !(await isSpaceMember(ownerId, workspaceId, perm))) {
        return { ok: false, status: 403, error: "Vous n'êtes pas membre de cet espace." };
    }

    const orgInfo = await prisma.organization.findUnique({
        where: { id: orgId },
        select: { features: true, maxStorage: true }
    });

    if (!orgInfo) {
        return { ok: false, status: 404, error: "Organisation introuvable." };
    }

    const features = (orgInfo.features as string[]) || [];
    if (!features.includes('files')) {
        return { ok: false, status: 403, error: "Le module Fichiers n'est pas inclus dans l'abonnement de cette organisation." };
    }

    // Each destination container must be checked separately: the permission
    // check above only bounds orgId/workspaceId, not the more specific
    // container the file will actually appear in (see audit H8).
    if (folderId) {
        // Même règle que P18 : le dossier appartient à l'espace déclaré (ou à
        // aucun espace si aucun n'est déclaré) — sans ça, un fichier « hors
        // espace » se rangeait dans le dossier d'un espace (audit QI7).
        const folder = await prisma.folder.findFirst({
            where: { id: folderId, orgId, workspaceId: workspaceId ?? null }, select: { id: true },
        });
        if (!folder) {
            return { ok: false, status: 403, error: 'Invalid folder' };
        }
    }

    if (messageId) {
        // Restricted to the message's own author: an attachment is added
        // to a message one writes oneself, never to someone else's.
        const msg = await prisma.message.findFirst({
            where: { id: messageId, senderId: ownerId }, select: { id: true },
        });
        if (!msg) {
            return { ok: false, status: 403, error: 'Invalid message' };
        }
    }

    if (dmMessageId) {
        const dm = await prisma.dMMessage.findFirst({
            where: { id: dmMessageId, senderId: ownerId }, select: { id: true },
        });
        if (!dm) {
            return { ok: false, status: 403, error: 'Invalid DM message' };
        }
    }

    let taskAttachmentFolderId: string | undefined;
    if (taskId) {
        // Attaching an image to a task only requires membership of the
        // task's org/space (not authorship) — several collaborators can
        // add context images to a shared task, unlike a chat message.
        const task = await prisma.task.findFirst({
            where: { id: taskId, organizationId: orgId },
            select: { id: true, title: true, spaceId: true, organizationId: true, attachmentsFolderId: true },
        });
        if (!task) {
            return { ok: false, status: 403, error: 'Invalid task' };
        }
        const taskPerm = await getPermission(ownerId, { orgId, spaceId: task.spaceId || undefined });
        // Membre de l'espace de la tâche : sinon un non-membre créait
        // <espace>/Tâches/<titre> dans un espace privé (audit QI7).
        if (!taskPerm || (task.spaceId && !(await isSpaceMember(ownerId, task.spaceId, taskPerm)))) {
            return { ok: false, status: 403, error: 'Invalid task' };
        }
        // Route the attachment into <espace>/Tâches/<titre de la tâche>
        // so it shows up in the file manager instead of being orphaned.
        taskAttachmentFolderId = await ensureTaskAttachmentsFolder(task, ownerId);
    }

    return { ok: true, maxStorage: orgInfo.maxStorage, taskAttachmentFolderId };
}
