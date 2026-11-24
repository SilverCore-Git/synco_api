import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { io } from '@/websocket/ws.js';
import { createAndSendNotification } from './notificationService.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

const userSummarySelect = { id: true, name: true, pseudo: true, avatarUrl: true } as const;

async function assertOrgMember(userId: string, orgId: string): Promise<ServiceResult<never> | null> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");
    return null;
}

function notifyRoute(orgId: string) {
    return { route: `/${orgId}/agenda` };
}

function broadcastGrant(grant: { ownerId: string; granteeId: string }) {
    io.to(`user:${grant.ownerId}`).emit('agenda:access-updated', { grant });
    io.to(`user:${grant.granteeId}`).emit('agenda:access-updated', { grant });
}

// ─── Demande / invitation ───────────────────────────────────────────────────

export async function requestAccess(requesterId: string, orgId: string, ownerId: string, level: 'READ' | 'WRITE'): Promise<ServiceResult<any>> {
    if (requesterId === ownerId) return fail(400, 'Vous ne pouvez pas demander accès à votre propre agenda.');

    const deniedRequester = await assertOrgMember(requesterId, orgId);
    if (deniedRequester) return deniedRequester;
    const deniedOwner = await assertOrgMember(ownerId, orgId);
    if (deniedOwner) return deniedOwner;

    const existing = await prisma.calendarAccessGrant.findUnique({
        where: { organizationId_ownerId_granteeId: { organizationId: orgId, ownerId, granteeId: requesterId } }
    });
    if (existing?.status === 'PENDING') return fail(409, 'Une demande est déjà en attente pour cet agenda.');

    const grant = existing
        ? await prisma.calendarAccessGrant.update({
            where: { id: existing.id },
            data: { level, status: 'PENDING', initiatedBy: 'REQUESTER', requestedAt: new Date(), respondedAt: null }
        })
        : await prisma.calendarAccessGrant.create({
            data: { organizationId: orgId, ownerId, granteeId: requesterId, level, status: 'PENDING', initiatedBy: 'REQUESTER' }
        });

    const requester = await prisma.user.findUnique({ where: { id: requesterId }, select: userSummarySelect });
    const notification = await createAndSendNotification({
        userId: ownerId,
        senderId: requesterId,
        type: 'CALENDAR_ACCESS_REQUEST',
        title: 'Demande d\'accès à votre agenda',
        body: level === 'WRITE' ? 'Souhaite pouvoir modifier votre agenda.' : 'Souhaite consulter votre agenda.',
        data: { type: 'CALENDAR_ACCESS_REQUEST', grantId: grant.id, ...notifyRoute(orgId) },
        metadata: { senderName: requester?.name, senderAvatar: requester?.avatarUrl }
    });
    io.to(`user:${ownerId}`).emit('notification:push', notification);

    return ok(grant);
}

export async function inviteAccess(ownerId: string, orgId: string, granteeId: string, level: 'READ' | 'WRITE'): Promise<ServiceResult<any>> {
    if (ownerId === granteeId) return fail(400, 'Vous ne pouvez pas vous inviter vous-même.');

    const deniedOwner = await assertOrgMember(ownerId, orgId);
    if (deniedOwner) return deniedOwner;
    const deniedGrantee = await assertOrgMember(granteeId, orgId);
    if (deniedGrantee) return deniedGrantee;

    const existing = await prisma.calendarAccessGrant.findUnique({
        where: { organizationId_ownerId_granteeId: { organizationId: orgId, ownerId, granteeId } }
    });
    if (existing?.status === 'PENDING') return fail(409, 'Une invitation est déjà en attente pour cet agenda.');

    const grant = existing
        ? await prisma.calendarAccessGrant.update({
            where: { id: existing.id },
            data: { level, status: 'PENDING', initiatedBy: 'OWNER', requestedAt: new Date(), respondedAt: null }
        })
        : await prisma.calendarAccessGrant.create({
            data: { organizationId: orgId, ownerId, granteeId, level, status: 'PENDING', initiatedBy: 'OWNER' }
        });

    const owner = await prisma.user.findUnique({ where: { id: ownerId }, select: userSummarySelect });
    const notification = await createAndSendNotification({
        userId: granteeId,
        senderId: ownerId,
        type: 'CALENDAR_ACCESS_INVITE',
        title: 'Accès à un agenda proposé',
        body: level === 'WRITE' ? 'Vous propose un accès en modification à son agenda.' : 'Vous propose de consulter son agenda.',
        data: { type: 'CALENDAR_ACCESS_INVITE', grantId: grant.id, ...notifyRoute(orgId) },
        metadata: { senderName: owner?.name, senderAvatar: owner?.avatarUrl }
    });
    io.to(`user:${granteeId}`).emit('notification:push', notification);

    return ok(grant);
}

// ─── Réponse ────────────────────────────────────────────────────────────────

export async function respondToGrant(userId: string, orgId: string, grantId: string, action: 'ACCEPT' | 'DECLINE', level?: 'READ' | 'WRITE'): Promise<ServiceResult<any>> {
    const grant = await prisma.calendarAccessGrant.findUnique({ where: { id: grantId } });
    if (!grant) return fail(404, 'Demande introuvable.');
    // Le module agenda est contrôlé sur l'org de l'URL (checkAgendaEnabled),
    // pas sur celle du grant : sans ce recoupement, un grantId d'une autre
    // organisation reste répondable depuis ici (audit QA5).
    if (grant.organizationId !== orgId) return fail(404, 'Demande introuvable.');
    if (grant.status !== 'PENDING') return fail(409, 'Cette demande a déjà été traitée.');

    // Seule la partie qui n'a pas initié la demande/invitation peut y répondre.
    const expectedResponder = grant.initiatedBy === 'REQUESTER' ? grant.ownerId : grant.granteeId;
    if (userId !== expectedResponder) return fail(403, "Vous n'êtes pas autorisé(e) à répondre à cette demande.");

    // Le niveau d'accès appartient au propriétaire de l'agenda. Quand c'est
    // lui qui répond (demande d'un collègue), il peut l'ajuster ; quand
    // c'est l'invité qui répond à une invitation du propriétaire, il ne fait
    // qu'accepter le niveau proposé tel quel — sinon une invitation en
    // lecture devient un accès en écriture choisi par l'invité (audit QA5).
    const responderIsOwner = userId === grant.ownerId;
    if (level && !responderIsOwner && level !== grant.level) {
        return fail(403, "Seul le propriétaire de l'agenda peut modifier le niveau d'accès.");
    }

    const status = action === 'ACCEPT' ? 'ACCEPTED' : 'DECLINED';
    const updated = await prisma.calendarAccessGrant.update({
        where: { id: grantId },
        data: {
            status,
            respondedAt: new Date(),
            ...(status === 'ACCEPTED' && level && responderIsOwner ? { level } : {})
        }
    });

    const initiatorId = grant.initiatedBy === 'REQUESTER' ? grant.granteeId : grant.ownerId;
    const responder = await prisma.user.findUnique({ where: { id: userId }, select: userSummarySelect });
    const notification = await createAndSendNotification({
        userId: initiatorId,
        senderId: userId,
        type: status === 'ACCEPTED' ? 'CALENDAR_ACCESS_GRANTED' : 'CALENDAR_ACCESS_DECLINED',
        title: status === 'ACCEPTED' ? 'Accès à l\'agenda accepté' : 'Accès à l\'agenda refusé',
        body: status === 'ACCEPTED'
            ? (updated.level === 'WRITE' ? 'Accès en modification accordé.' : 'Accès en lecture seule accordé.')
            : 'Votre demande a été refusée.',
        data: { type: `CALENDAR_ACCESS_${status}`, grantId: updated.id, ...notifyRoute(updated.organizationId) },
        metadata: { senderName: responder?.name, senderAvatar: responder?.avatarUrl }
    });
    io.to(`user:${initiatorId}`).emit('notification:push', notification);

    broadcastGrant(updated);
    return ok(updated);
}

export async function revokeGrant(userId: string, orgId: string, grantId: string): Promise<ServiceResult<{ grantId: string }>> {
    const grant = await prisma.calendarAccessGrant.findUnique({ where: { id: grantId } });
    if (!grant || grant.organizationId !== orgId) return fail(404, 'Accès introuvable.');
    if (userId !== grant.ownerId && userId !== grant.granteeId) return fail(403, "Vous n'êtes pas autorisé(e) à modifier cet accès.");
    if (grant.status === 'REVOKED') return ok({ grantId });

    const updated = await prisma.calendarAccessGrant.update({ where: { id: grantId }, data: { status: 'REVOKED', respondedAt: new Date() } });

    const otherPartyId = userId === grant.ownerId ? grant.granteeId : grant.ownerId;
    if (grant.status === 'ACCEPTED') {
        const revoker = await prisma.user.findUnique({ where: { id: userId }, select: userSummarySelect });
        const notification = await createAndSendNotification({
            userId: otherPartyId,
            senderId: userId,
            type: 'CALENDAR_ACCESS_REVOKED',
            title: 'Accès à l\'agenda retiré',
            body: userId === grant.ownerId ? "L'accès à cet agenda a été retiré." : 'A cessé de partager son agenda.',
            data: { type: 'CALENDAR_ACCESS_REVOKED', grantId, ...notifyRoute(grant.organizationId) },
            metadata: { senderName: revoker?.name, senderAvatar: revoker?.avatarUrl }
        });
        io.to(`user:${otherPartyId}`).emit('notification:push', notification);
    }

    broadcastGrant(updated);
    return ok({ grantId });
}

// ─── Consultation ───────────────────────────────────────────────────────────

export async function listMyGrants(userId: string, orgId: string): Promise<ServiceResult<{ asOwner: any[]; asGrantee: any[] }>> {
    const denied = await assertOrgMember(userId, orgId);
    if (denied) return denied;

    const [asOwner, asGrantee] = await Promise.all([
        prisma.calendarAccessGrant.findMany({
            where: { organizationId: orgId, ownerId: userId },
            include: { grantee: { select: userSummarySelect } },
            orderBy: { requestedAt: 'desc' }
        }),
        prisma.calendarAccessGrant.findMany({
            where: { organizationId: orgId, granteeId: userId },
            include: { owner: { select: userSummarySelect } },
            orderBy: { requestedAt: 'desc' }
        })
    ]);

    return ok({ asOwner, asGrantee });
}

export async function setGrantColor(userId: string, orgId: string, grantId: string, color: string): Promise<ServiceResult<any>> {
    const grant = await prisma.calendarAccessGrant.findUnique({ where: { id: grantId } });
    if (!grant || grant.organizationId !== orgId) return fail(404, 'Accès introuvable.');
    if (grant.granteeId !== userId) return fail(403, "Vous n'êtes pas autorisé(e) à modifier cet affichage.");

    const updated = await prisma.calendarAccessGrant.update({ where: { id: grantId }, data: { color } });
    return ok(updated);
}
