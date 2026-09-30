import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { ensureTaskAttachmentsFolder } from './taskAttachmentFolder.js';

/**
 * Contrôles communs à tout dépôt de fichier (POST /upload en une requête,
 * POST /uploads pour l'upload par morceaux) : les deux chemins doivent
 * appliquer exactement les mêmes règles d'accès.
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
        const folder = await prisma.folder.findFirst({
            where: { id: folderId, orgId }, select: { id: true },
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
        if (!taskPerm) {
            return { ok: false, status: 403, error: 'Invalid task' };
        }
        // Route the attachment into <espace>/Tâches/<titre de la tâche>
        // so it shows up in the file manager instead of being orphaned.
        taskAttachmentFolderId = await ensureTaskAttachmentsFolder(task, ownerId);
    }

    return { ok: true, maxStorage: orgInfo.maxStorage, taskAttachmentFolderId };
}

/**
 * Type MIME à enregistrer pour un fichier non-E2EE, déterminé par signature
 * binaire plutôt que d'après le Content-Type déclaré par le client.
 *
 * Pour un fichier E2EE, les octets sont le chiffré du client : la détection
 * par signature n'a pas de sens (et la liste blanche texte, qui sert à
 * attraper les SVG/HTML déguisés, classerait tout en inconnu). Le risque
 * d'affichage inline qu'elle protège ne s'applique pas non plus : le chiffré
 * servi est opaque, pas du balisage interprétable par le navigateur.
 */
export async function detectSafeMimeType(
    filePath: string,
    declaredMimeType: string | undefined,
    isE2EE: boolean
): Promise<{ mimeType: string; forceDownload: boolean }> {

    if (isE2EE) {
        return { mimeType: declaredMimeType || 'application/octet-stream', forceDownload: false };
    }

    const { fileTypeFromFile } = await import('file-type');
    const typeInfo = await fileTypeFromFile(filePath);

    // Structured text formats undetectable by binary signature: explicit
    // allowlist rather than trusting the client-supplied Content-Type.
    const TEXT_MIME_ALLOWLIST = new Set(['text/plain', 'text/csv', 'application/json', 'text/markdown', 'text/x-markdown']);
    if (typeInfo) {
        return { mimeType: typeInfo.mime, forceDownload: false };
    }
    if (declaredMimeType && TEXT_MIME_ALLOWLIST.has(declaredMimeType)) {
        return { mimeType: declaredMimeType, forceDownload: false };
    }
    // Unrecognized by signature AND outside the allowlist (SVG, HTML
    // included): store as generic octet-stream, never inline-renderable.
    return { mimeType: 'application/octet-stream', forceDownload: true };
}
