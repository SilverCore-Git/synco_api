import { Prisma, type CdnTransfer } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';

/**
 * Quota de stockage par organisation, tenu en base.
 *
 *   utilisé = Σ StoredFile.size + Σ CdnTransfer.size (transferts OPEN)
 *
 * Un transfert ouvert réserve sa taille dès l'ouverture, avant tout octet
 * reçu par le CDN. Le contrôle et la création du transfert se font dans une
 * transaction Serializable : deux ouvertures simultanées qui, chacune sous
 * la limite, la dépasseraient ensemble sont détectées par PostgreSQL (échec
 * de sérialisation, P2034) et la perdante est rejouée. Valable après un
 * redémarrage et avec plusieurs processus API.
 */

/** Transferts ouverts (non expirés) par utilisateur. */
export const MAX_OPEN_TRANSFERS_PER_USER = 16;

const MAX_ATTEMPTS = 5;

export type OpenTransferResult =
    | { ok: true; transfer: CdnTransfer }
    | { ok: false; reason: 'quota' | 'too_many' };

const isSerializationFailure = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';

/**
 * Crée le transfert si l'organisation a la place. maxStorage <= 0 signifie
 * « illimité ».
 */
export async function openTransferWithQuota(
    data: Prisma.CdnTransferUncheckedCreateInput,
    maxStorage: bigint,
): Promise<OpenTransferResult> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await prisma.$transaction(async (tx) => {
                const open = await tx.cdnTransfer.count({
                    where: { ownerId: data.ownerId, status: 'OPEN', expiresAt: { gt: new Date() } },
                });
                if (open >= MAX_OPEN_TRANSFERS_PER_USER) {
                    return { ok: false, reason: 'too_many' } as const;
                }

                if (maxStorage > 0n) {
                    const [files, transfers] = await Promise.all([
                        tx.storedFile.aggregate({ where: { orgId: data.orgId }, _sum: { size: true } }),
                        tx.cdnTransfer.aggregate({ where: { orgId: data.orgId, status: 'OPEN' }, _sum: { size: true } }),
                    ]);
                    const used = (files._sum.size ?? 0n) + (transfers._sum.size ?? 0n);
                    if (used + BigInt(data.size) > maxStorage) {
                        return { ok: false, reason: 'quota' } as const;
                    }
                }

                const transfer = await tx.cdnTransfer.create({ data });
                return { ok: true, transfer } as const;
            }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        } catch (error) {
            if (!isSerializationFailure(error) || attempt >= MAX_ATTEMPTS) throw error;
            // Rejouée après un court délai aléatoire, pour désynchroniser les
            // transactions concurrentes.
            await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40 * attempt));
        }
    }
}

/** Espace utilisé par une organisation (fichiers + transferts en cours). */
export async function storageUsed(orgId: string): Promise<bigint> {
    const [files, transfers] = await Promise.all([
        prisma.storedFile.aggregate({ where: { orgId }, _sum: { size: true } }),
        prisma.cdnTransfer.aggregate({ where: { orgId, status: 'OPEN' }, _sum: { size: true } }),
    ]);
    return (files._sum.size ?? 0n) + (transfers._sum.size ?? 0n);
}
