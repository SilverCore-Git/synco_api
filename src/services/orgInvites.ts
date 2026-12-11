import crypto from 'crypto';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { sendEmail } from '@/services/emailService.js';
import { buildOrgInviteEmail } from '@/services/emailTemplates.js';
import { appDomain } from '@/services/emailLayout.js';
import { svcOk, svcFail } from '@/services/roleService.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import { ORG_MEMBER_LIMIT } from '@/config/orgLimits.js';
import { countOrgSeats, isOrgFull, orgMemberLimitBody, runSerializable } from '@/services/orgMemberLimit.js';
import { publicUserData } from '@/services/presence.js';

/**
 * Ajouts de membres / d'invitations nominatives soumis à la limite PC30 (`ORG_MEMBER_LIMIT`).
 * Chaque fonction compte et écrit dans UNE transaction `Serializable`.
 */

type Client = typeof prisma;

export interface AcceptInviteInput {
    code: string;
    invite: { id: string; organizationId: string; email: string | null; maxUses: number | null };
    userId: string;
}

/**
 * Acceptation d'une invitation (lien réutilisable ou nominative). Un lien réutilisable prend une place
 * à l'acceptation ; une invitation nominative en occupait déjà une (exclue du décompte : elle devient
 * le membre). Un utilisateur déjà membre ne prend pas de place.
 */
export async function acceptOrgInvite(client: Client, { code, invite, userId }: AcceptInviteInput, limit: number = ORG_MEMBER_LIMIT) {
    return runSerializable(client, async (tx) => {
        const existingMember = await tx.orgMember.findFirst({
            where: { organizationId: invite.organizationId, userId },
            select: { id: true },
        });
        if (existingMember) return { ok: false as const, reason: 'already_member' as const };

        const seats = await countOrgSeats(tx, invite.organizationId, { excludeInviteIds: invite.email ? [invite.id] : [] });
        if (seats >= limit) return { ok: false as const, reason: 'org_member_limit' as const };

        // Décompte atomique de l'usage (audit QA17) ; refus de la limite posé AVANT pour ne rien consommer.
        const consumed = await tx.orgInvite.updateMany({
            where: {
                code,
                expiresAt: { gt: new Date() },
                OR: [{ maxUses: null }, { uses: { lt: invite.maxUses ?? 0 } }],
            },
            data: { uses: { increment: 1 } },
        });
        if (consumed.count === 0) return { ok: false as const, reason: 'exhausted' as const };

        const member = await tx.orgMember.create({
            data: { organizationId: invite.organizationId, userId, role: 'MEMBER' },
            include: {
                // Cet objet part en broadcast WebSocket à toute la room `org:<id>` : liste blanche obligatoire,
                // jamais la ligne User complète (audit P2). `email` conservé : même audience que GET /api/orgs/:orgId.
                user: { select: { ...PUBLIC_USER_SELECT, email: true, updatedAt: true, data: true } },
            },
        });

        await tx.thread.updateMany({
            where: { organizationId: invite.organizationId, workspaceId: null, isPrivate: false },
            data: { membersId: { push: userId } },
        });
        await tx.category.updateMany({
            where: { organizationId: invite.organizationId, workspaceId: null },
            data: { membersId: { push: userId } },
        });

        return { ok: true as const, member: { ...member, user: { ...member.user, data: publicUserData(member.user.data) } } };
    });
}

export interface EmailInviteInput {
    organizationId: string;
    email: string;
    code: string;
    creatorId: string;
    expiresAt: Date;
    /** Invitations en attente pour la même adresse : remplacées (donc exclues du décompte). */
    duplicateIds: string[];
}

/** Invitation nominative : une place tant qu'elle est en attente. Remplacer un doublon ne change rien. */
export async function createEmailInvite(client: Client, input: EmailInviteInput, limit: number = ORG_MEMBER_LIMIT) {
    return runSerializable(client, async (tx) => {
        const seats = await countOrgSeats(tx, input.organizationId, { excludeInviteIds: input.duplicateIds });
        if (seats >= limit) return { ok: false as const, reason: 'org_member_limit' as const };

        if (input.duplicateIds.length > 0) {
            await tx.orgInvite.deleteMany({ where: { id: { in: input.duplicateIds } } });
        }
        const invite = await tx.orgInvite.create({
            data: {
                code: input.code,
                organizationId: input.organizationId,
                email: input.email,
                maxUses: 1,
                expiresAt: input.expiresAt,
                creatorId: input.creatorId,
            },
        });
        return { ok: true as const, invite };
    });
}

// ============================================
// Création, liste et révocation des invitations (routes `orgs.users.ts` et outils de l'agent, L15d)
// ============================================

export const INVITES_PAGE_MAX = 100;

async function canManageMembers(userId: string, orgId: string): Promise<boolean> {
    const perm = await getPermission(userId, { orgId });
    return !!perm && (perm.isOwner || !!perm.permissions['ORG_MEMBERS']);
}

/** Lien d'invitation réutilisable (`POST /inviteLink/create`). */
export async function createOrgInviteLink(
    userId: string,
    orgId: string,
    input: { maxUses?: number | null; expiresInHours: number },
) {
    if (!(await canManageMembers(userId, orgId))) return svcFail(403, 'Unauthorized');

    // Un lien réutilisable ne prend de place qu'à l'acceptation (PC30) ; inutile d'en créer un tant que l'org est pleine.
    if (await isOrgFull(prisma, orgId)) return { ok: false as const, status: 409, body: { ...orgMemberLimitBody() } };

    const invite = await prisma.orgInvite.create({
        data: {
            code: crypto.randomUUID().replace(/-/g, ''),
            organizationId: orgId,
            maxUses: input.maxUses,
            expiresAt: new Date(Date.now() + input.expiresInHours * 3600000),
            creatorId: userId,
        },
    });
    return svcOk(invite);
}

/** Invitation nominative par e-mail (`POST /inviteLink/email`) : un seul usage, 7 jours, e-mail via `buildOrgInviteEmail` (`buildEmail`). */
export async function sendOrgInviteEmail(userId: string, orgId: string, email: string) {
    if (!(await canManageMembers(userId, orgId))) return svcFail(403, 'Unauthorized');

    const expiresAt = new Date(Date.now() + 7 * 24 * 3600000);
    const [requester, org] = await Promise.all([
        prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
        prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } }),
    ]);
    if (!org) return svcFail(404, 'Organisation introuvable');

    const normalizedEmail = email.toLowerCase();

    // `email` est chiffré (non déterministe) : impossible de filtrer en base, on compare en mémoire une fois déchiffré.
    const [members, pendingInvites] = await Promise.all([
        prisma.orgMember.findMany({ where: { organizationId: orgId }, select: { user: { select: { email: true } } } }),
        prisma.orgInvite.findMany({ where: { organizationId: orgId, email: { not: null } }, select: { id: true, email: true } }),
    ]);

    // Déjà membre : une invitation n'a pas de sens, et accept() la refuserait de toute façon (409).
    if (members.some(m => m.user.email.toLowerCase() === normalizedEmail)) {
        return svcFail(409, 'Cette personne est déjà membre de l\'organisation.');
    }

    // Une invitation déjà en attente pour cette adresse est remplacée (le même bouton sert à « renvoyer »).
    const duplicateIds = pendingInvites.filter(inv => inv.email?.toLowerCase() === normalizedEmail).map(inv => inv.id);
    const code = crypto.randomUUID().replace(/-/g, '');

    const created = await createEmailInvite(prisma, { organizationId: orgId, email, code, creatorId: userId, expiresAt, duplicateIds });
    if (!created.ok) return { ok: false as const, status: 409, body: { ...orgMemberLimitBody() } };
    const invite = created.invite;

    const { subject, html, text } = buildOrgInviteEmail({
        organizationName: org.name,
        inviterName: requester?.name,
        inviteUrl: `${appDomain()}/invite/${code}`,
    });
    const sent = await sendEmail({ to: email, subject, html, text });
    if (!sent) {
        // L'invitation existe déjà en base (utile pour « renvoyer » ensuite) : on prévient que l'e-mail n'est pas parti.
        return svcFail(502, "L'invitation a été créée mais l'e-mail n'a pas pu être envoyé.", { invite });
    }
    return svcOk(invite);
}

/** Invitations de l'org, plus récentes d'abord. Sans `page` : toutes (route) ; avec `page` : une tranche bornée (outil). */
export async function listOrgInvites(userId: string, orgId: string, page?: { limit: number; after?: string }) {
    if (!(await canManageMembers(userId, orgId))) return svcFail(403, 'Unauthorized');

    const limit = page ? Math.min(Math.max(page.limit, 1), INVITES_PAGE_MAX) : undefined;
    const rows = await prisma.orgInvite.findMany({
        where: { organizationId: orgId },
        orderBy: limit ? [{ createdAt: 'desc' }, { id: 'desc' }] : { createdAt: 'desc' },
        ...(limit ? { take: limit + 1, ...(page?.after ? { cursor: { id: page.after }, skip: 1 } : {}) } : {}),
    });
    const items = limit ? rows.slice(0, limit) : rows;
    return svcOk({ items, next: limit && rows.length > limit ? items[items.length - 1]!.id : null });
}

/**
 * Révocation (`DELETE /inviteLink/:code`). L'outil désigne l'invitation par son `id` et l'org courante ;
 * une invitation d'une autre org est « introuvable » (l'autorisation porte sur `orgId`, l'effet aussi).
 */
export async function revokeOrgInvite(userId: string, ref: { code: string } | { id: string }, orgId?: string) {
    const invite = await prisma.orgInvite.findUnique({ where: 'code' in ref ? { code: ref.code } : { id: ref.id } });
    if (!invite || (orgId !== undefined && invite.organizationId !== orgId)) return svcFail(404, 'Invite not found');
    if (!(await canManageMembers(userId, invite.organizationId))) return svcFail(403, 'Unauthorized');
    await prisma.orgInvite.delete({ where: { id: invite.id } });
    return svcOk({ success: true });
}
