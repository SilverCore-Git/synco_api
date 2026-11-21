import type { prisma } from '@/lib/prisma.js';
import { ORG_MEMBER_LIMIT } from '@/config/orgLimits.js';

/**
 * Limite de membres par organisation (PC30). Comptage et écriture partagent la même transaction
 * `Serializable` (voir `runSerializable`) : deux ajouts concurrents à `limite − 1` ne peuvent pas tous
 * deux réussir. Aucun SQL brut, uniquement le query builder Prisma.
 */

type Db = Pick<typeof prisma, 'orgMember' | 'orgInvite'>;

/** Corps de la réponse `409` quand la limite est atteinte (documenté dans la spec). */
export function orgMemberLimitBody(limit: number = ORG_MEMBER_LIMIT): { error: 'org_member_limit'; limit: number } {
    return { error: 'org_member_limit', limit };
}

interface InviteRow { uses: number; maxUses: number | null }

/** Invitation nominative encore utilisable : le filtre de date est dans la requête, celui-ci complète. */
export function isUnconsumed(invite: InviteRow): boolean {
    return invite.maxUses === null || invite.uses < invite.maxUses;
}

/**
 * Places prises dans l'org : membres + invitations nominatives (e-mail renseigné) en attente, non
 * expirées (`expiresAt` nul = jamais) et non consommées. `excludeInviteIds` retire des invitations du
 * décompte (celle qu'on accepte devient un membre ; celle qu'on remplace disparaît).
 */
export async function countOrgSeats(
    db: Db,
    orgId: string,
    { excludeInviteIds = [], now = new Date() }: { excludeInviteIds?: string[]; now?: Date } = {},
): Promise<number> {
    const [members, pending] = await Promise.all([
        db.orgMember.count({ where: { organizationId: orgId } }),
        countPendingNamedInvites(db, orgId, { excludeInviteIds, now }),
    ]);
    return members + pending;
}

/** Invitations nominatives en attente (exposé au front avec le nombre de membres). */
export async function countPendingNamedInvites(
    db: Db,
    orgId: string,
    { excludeInviteIds = [], now = new Date() }: { excludeInviteIds?: string[]; now?: Date } = {},
): Promise<number> {
    const invites = await db.orgInvite.findMany({
        where: {
            organizationId: orgId,
            email: { not: null },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            ...(excludeInviteIds.length ? { id: { notIn: excludeInviteIds } } : {}),
        },
        select: { uses: true, maxUses: true },
    });
    return invites.filter(isUnconsumed).length;
}

/** Vrai si l'org n'a plus de place pour un membre de plus. */
export async function isOrgFull(
    db: Db,
    orgId: string,
    opts: { excludeInviteIds?: string[]; limit?: number } = {},
): Promise<boolean> {
    return (await countOrgSeats(db, orgId, opts)) >= (opts.limit ?? ORG_MEMBER_LIMIT);
}

type Client = typeof prisma;
/** Client transactionnel du client Prisma étendu (chiffrement de champs). */
export type Tx = Parameters<Parameters<Client['$transaction']>[0]>[0];

const MAX_ATTEMPTS = 6;

/**
 * Exécute `fn` dans une transaction `Serializable`. En cas de conflit de sérialisation (P2034), la
 * transaction perdante est rejouée : elle voit alors la ligne de l'autre et refuse proprement.
 */
export async function runSerializable<T>(
    client: Client,
    fn: (tx: Tx) => Promise<T>,
): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await client.$transaction(fn, { isolationLevel: 'Serializable' });
        } catch (error) {
            const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
            if (code !== 'P2034' || attempt >= MAX_ATTEMPTS) throw error;
            await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20 * attempt));
        }
    }
}
