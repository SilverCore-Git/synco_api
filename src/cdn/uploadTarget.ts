import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { isSpaceMember, requireThreadAccess } from '@/utils/access.js';
import { ensureTaskAttachmentsFolder } from './taskAttachmentFolder.js';
import { checkThreadFileTarget } from './threadFileTarget.js';
import { getSupportRole } from '@/services/supportService.js';
import type { SupportChannel } from '@prisma/client';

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
    // Fichier de salon rangé dans un dossier d'espace (transcription d'appel, L19a) : réservé au finaliseur d'une
    // transcription en cours de finalisation.
    threadId?: string;
    // Pièce jointe de ticket de support (SUPPORT_FEATURE.md §2.3/§6) : ni
    // organisation, ni quota, ni module "files" — un conteneur à part.
    supportTicketId?: string;
    supportMessageId?: string;
    supportChannel?: SupportChannel;
}

export type UploadTargetResult =
    | { ok: true; maxStorage: bigint; taskAttachmentFolderId?: string }
    | { ok: false; status: number; error: string };

/** 25 Mo par fichier, 200 Mo par ticket (SUPPORT_FEATURE.md §2.3). */
export const SUPPORT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const SUPPORT_MAX_TICKET_BYTES = 200 * 1024 * 1024;

/**
 * Pièce jointe de ticket de support : conteneur entièrement séparé du reste
 * (pas d'organisation, pas de quota d'organisation, pas de module "files").
 * Accès : le créateur du ticket (uniquement sur le canal PUBLIC) ou un
 * membre de l'équipe support (PUBLIC ou INTERNAL) — jamais un tiers.
 */
async function resolveSupportUploadTarget(
    ownerId: string,
    supportTicketId: string,
    supportChannel: SupportChannel | undefined,
    supportMessageId: string | undefined,
    size: number,
): Promise<UploadTargetResult> {
    if (!supportChannel) {
        return { ok: false, status: 400, error: 'supportChannel requis pour une pièce jointe de support.' };
    }

    const ticket = await prisma.supportTicket.findUnique({
        where: { id: supportTicketId },
        select: { id: true, creatorId: true, status: true },
    });
    if (!ticket) {
        return { ok: false, status: 404, error: 'Ticket introuvable.' };
    }

    const role = await getSupportRole(ownerId);
    const isTeam = role !== null;
    const isCreator = ticket.creatorId === ownerId;

    if (supportChannel === 'INTERNAL') {
        if (!isTeam) {
            return { ok: false, status: 403, error: "Le canal interne est réservé à l'équipe support." };
        }
    } else if (!isTeam && !isCreator) {
        return { ok: false, status: 403, error: 'Accès refusé à ce ticket.' };
    }

    if (ticket.status === 'CLOSED') {
        return { ok: false, status: 409, error: 'Ce ticket est clos.' };
    }

    if (size > SUPPORT_MAX_FILE_BYTES) {
        return { ok: false, status: 413, error: 'Fichier trop volumineux (25 Mo maximum).' };
    }

    // Plafond par ticket : somme des pièces jointes déjà stockées + les
    // transferts encore ouverts (même logique que le quota d'organisation,
    // voir storageQuota.ts), pour ne pas pouvoir le dépasser en multipliant
    // les envois simultanés.
    const [storedAgg, openAgg] = await Promise.all([
        prisma.storedFile.aggregate({ where: { supportTicketId }, _sum: { size: true } }),
        prisma.cdnTransfer.aggregate({ where: { supportTicketId, status: 'OPEN' }, _sum: { size: true } }),
    ]);
    const used = Number(storedAgg._sum.size ?? 0n) + Number(openAgg._sum.size ?? 0n);
    if (used + size > SUPPORT_MAX_TICKET_BYTES) {
        return { ok: false, status: 413, error: 'Limite de 200 Mo par ticket atteinte.' };
    }

    // Si un message est déjà désigné (edit-message-files), il doit
    // appartenir à ce ticket et à ce canal, et son auteur doit être
    // l'appelant (même règle que les threads, cf. thread.ts edit-message-files).
    if (supportMessageId) {
        const msg = await prisma.supportMessage.findFirst({
            where: { id: supportMessageId, ticketId: supportTicketId, channel: supportChannel, senderId: ownerId },
            select: { id: true },
        });
        if (!msg) {
            return { ok: false, status: 403, error: 'Message de support invalide.' };
        }
    }

    // maxStorage <= 0 = illimité (resolveUploadTarget/storageQuota.ts) : le
    // plafond ci-dessus a déjà été appliqué, inutile d'en reposer un second.
    return { ok: true, maxStorage: 0n };
}

export async function resolveUploadTarget(ownerId: string, input: UploadTargetInput, size?: number): Promise<UploadTargetResult> {

    const { orgId, workspaceId, messageId, dmMessageId, folderId, taskId, threadId, supportTicketId, supportChannel, supportMessageId } = input;

    // Un ticket de support est un conteneur entièrement à part (pas
    // d'organisation, pas de quota) : s'il est présent, AUCUN autre champ de
    // destination ne doit l'être, sinon un appelant pourrait fournir
    // supportTicketId (son propre ticket, donc accepté par
    // resolveSupportUploadTarget) ET, par exemple, messageId/folderId d'un
    // salon ou d'un dossier auquel il n'a pas accès — le fichier se
    // retrouverait finalisé avec CES références-là, jamais revérifiées
    // puisque la branche support ne les contrôle pas. Et dans l'autre sens,
    // supportChannel/supportMessageId n'ont aucun sens sans supportTicketId.
    const hasClassicTarget = Boolean(orgId || workspaceId || messageId || dmMessageId || folderId || taskId || threadId);
    if (supportTicketId && hasClassicTarget) {
        return { ok: false, status: 400, error: 'supportTicketId ne peut pas être combiné à une autre destination.' };
    }
    if (!supportTicketId && (supportChannel || supportMessageId)) {
        return { ok: false, status: 400, error: 'supportChannel/supportMessageId nécessitent supportTicketId.' };
    }

    if (supportTicketId) {
        return resolveSupportUploadTarget(ownerId, supportTicketId, supportChannel, supportMessageId, size ?? 0);
    }

    // Dans un dossier : ses accès comptent (lecture seule → pas de dépôt).
    const perm = await getPermission(ownerId, { orgId, spaceId: workspaceId, folderId: folderId || undefined });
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

    if (threadId) {
        const refusal = await checkThreadFileTarget(prisma, requireThreadAccess, new Date(), ownerId, { orgId, workspaceId, folderId, messageId, dmMessageId, taskId, threadId });
        if (refusal) return refusal;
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
