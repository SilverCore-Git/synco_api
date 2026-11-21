import type { prisma } from '@/lib/prisma.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import { ORG_MEMBER_LIMIT } from '@/config/orgLimits.js';
import { countOrgSeats, runSerializable } from '@/services/orgMemberLimit.js';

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

        return { ok: true as const, member };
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
