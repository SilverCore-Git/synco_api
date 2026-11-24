import crypto from 'crypto';
import type { ThreadInvite } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { requireThreadAccess } from '@/utils/access.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

/** Garde des outils IA : l'invitation doit viser un salon de l'org de la conversation (l'identifiant vient du modèle, cf. audit QI8). */
export async function ensureInviteInOrg(orgId: string, inviteId: string): Promise<ServiceResult<null>> {
    const invite = await prisma.threadInvite.findFirst({
        where: { id: inviteId, thread: { OR: [{ organizationId: orgId }, { workspace: { orgId } }] } },
        select: { id: true },
    });
    return invite ? ok(null) : fail(404, 'Lien introuvable dans cette organisation.');
}

const MAX_HOURS = 24 * 30;

/** Crée un lien d'invitation éphémère pour un salon vocal (POST /threads/:threadId/invites). `expiresIn` en heures. */
export async function createThreadInvite(
    userId: string,
    threadId: string,
    input: { expiresIn?: unknown; maxUses?: unknown },
): Promise<ServiceResult<{ invite: ThreadInvite }>> {
    // `getPermission` seul ne vérifie que l'appartenance à l'ORGANISATION :
    // il laissait donc tout membre fabriquer un lien d'accès vers un salon
    // vocal privé dont il n'est pas membre (audit P4).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) return fail(access.status, access.error);
    const perm = access.perm;

    const thread = await prisma.thread.findUnique({ where: { id: threadId } });
    if (!thread || thread.type !== 'vocal') {
        return fail(400, 'Salon introuvable ou ce n\'est pas un salon vocal.');
    }

    // Partager un salon est une action distincte d'y accéder : la réserver
    // au propriétaire du salon et aux porteurs de SHARE (audit P4).
    if (thread.ownerId !== userId && !perm.permissions['SHARE'] && !perm.isOwner) {
        return fail(403, "Vous n'avez pas la permission de partager ce salon.");
    }

    // Générer un code unique (16 chars)
    const code = crypto.randomBytes(8).toString('hex');

    // Expiration — bornée à 30 jours : "jamais" n'est pas un choix sûr pour
    // un lien d'accès à un appel vocal (cf. audit L7).
    const expiresAt = new Date();
    const hours = typeof input.expiresIn === 'number' ? input.expiresIn : 24;
    const effectiveHours = hours === 0 ? MAX_HOURS : Math.min(hours, MAX_HOURS);
    expiresAt.setHours(expiresAt.getHours() + effectiveHours);

    const invite = await prisma.threadInvite.create({
        data: {
            code,
            threadId,
            creatorId: userId,
            expiresAt,
            maxUses: typeof input.maxUses === 'number' && input.maxUses > 0 ? Math.floor(input.maxUses) : null,
        },
    });
    return ok({ invite });
}

/** Liens actifs d'un salon (GET /threads/:threadId/invites) : renvoie les codes eux-mêmes. */
export async function listThreadInvites(userId: string, threadId: string): Promise<ServiceResult<{ invites: ThreadInvite[] }>> {
    // Ce listing renvoie les codes eux-mêmes : y donner accès à tout membre
    // de l'organisation équivaut à lui ouvrir le salon privé (audit P4).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) return fail(access.status, access.error);

    const invites = await prisma.threadInvite.findMany({
        where: { threadId, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
    });
    return ok({ invites });
}

/** Liens actifs créés par l'appelant, tous salons confondus (GET /threads/invites/me). */
export async function listMyThreadInvites(userId: string): Promise<ServiceResult<{ invites: ThreadInvite[] }>> {
    const invites = await prisma.threadInvite.findMany({
        where: { creatorId: userId, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
    });
    return ok({ invites });
}

/** Révoque un lien (DELETE /threads/invites/:inviteId). */
export async function revokeThreadInvite(userId: string, inviteId: string): Promise<ServiceResult<{ success: true }>> {
    const invite = await prisma.threadInvite.findUnique({ where: { id: inviteId } });
    if (!invite) return fail(404, 'Lien introuvable');

    // Même frontière : révoquer le lien d'un salon privé suppose d'y avoir
    // accès (audit P4).
    const access = await requireThreadAccess(userId, invite.threadId);
    if (!access.ok) return fail(access.status, access.error);

    // Révoquer : le créateur du lien, le propriétaire du salon, ou un porteur de SHARE (comme pour le créer).
    if (invite.creatorId !== userId && !access.perm.isOwner && !access.perm.permissions['SHARE']) {
        const thread = await prisma.thread.findUnique({ where: { id: invite.threadId }, select: { ownerId: true } });
        if (thread?.ownerId !== userId) return fail(403, "Vous n'avez pas la permission de révoquer ce lien.");
    }

    await prisma.threadInvite.delete({ where: { id: inviteId } });
    return ok({ success: true });
}

/** Liens actifs créés par l'appelant pour les salons d'UNE organisation (outil `list_thread_invites` sans salon) : une seule requête bornée. */
export async function listMyThreadInvitesInOrg(userId: string, orgId: string, take = 100): Promise<ServiceResult<{ invites: ThreadInvite[] }>> {
    const invites = await prisma.threadInvite.findMany({
        where: {
            creatorId: userId,
            expiresAt: { gt: new Date() },
            thread: { OR: [{ organizationId: orgId }, { workspace: { orgId } }] },
        },
        orderBy: { createdAt: 'desc' },
        take,
    });
    return ok({ invites });
}
