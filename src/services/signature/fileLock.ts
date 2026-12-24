import { prisma } from '@/lib/prisma.js';
import type { TxClient } from '@/services/keyRotation/keyRotationService.js';

/**
 * Verrou de signature (E_SIGNATURE_FEATURE.md §3.2) : tant qu'une demande est en attente et non
 * expirée, le contenu du fichier ne change pas. Le signataire signe exactement le PDF préparé, et
 * son PDF signé (une suite de révisions ajoutées à ces octets) peut le remplacer.
 */

export const activeRequestWhere = (now = new Date()) => ({ status: 'PENDING' as const, expiresAt: { gt: now } });

/** Demande en attente sur le fichier, autre que `exceptRequestId` (le PDF signé de cette demande passe). */
export async function isFileLockedForSignature(fileId: string, exceptRequestId?: string | null, db: TxClient = prisma): Promise<boolean> {
    const lock = await db.signatureRequest.findFirst({
        where: { fileId, ...activeRequestWhere(), ...(exceptRequestId ? { id: { not: exceptRequestId } } : {}) },
        select: { id: true },
    });
    return !!lock;
}

/** Erreur de verrou, partagée par les transferts et les routes. */
export const FILE_LOCKED = 'file_locked_for_signature';
