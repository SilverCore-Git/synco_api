import * as fs from 'fs/promises';
import * as path from 'path';
import { prisma } from '@/lib/prisma.js';
import { fileManager } from './FileManager.js';
import { OPEN_TRANSFER_GRACE_MS } from './cdnTransfers.js';

/**
 * Entretien du stockage, toutes les 10 minutes (idempotent : plusieurs
 * processus API peuvent le lancer en même temps) :
 *
 * 1. Transferts OPEN expirés depuis plus de OPEN_TRANSFER_GRACE_MS :
 *    ABORTED, quota libéré. Le CDN supprime de son côté ses sessions.
 * 2. Transferts terminés ou annulés depuis plus de 7 jours : supprimés.
 * 3. Blobs orphelins : un fichier <uuid>.enc que ne référence ni un
 *    StoredFile ni un transfert OPEN, inchangé depuis plus de 6 h. Couvre
 *    les suppressions en cascade (message, organisation, compte) qui
 *    retirent la ligne sans passer par fileManager.deleteFile().
 * 4. Journal d'accès des liens de téléchargement de plus de 90 jours.
 */

const INTERVAL_MS = 10 * 60 * 1000;
const LINK_EVENTS_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const FINISHED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Bien au-delà de toute finalisation en cours (rappels du CDN compris). */
export const ORPHAN_MIN_AGE_MS = 6 * 60 * 60 * 1000;
const BATCH = 500;

const BLOB_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.enc$/;

export async function expireTransfers(now = Date.now()): Promise<number> {
    const { count } = await prisma.cdnTransfer.updateMany({
        where: { status: 'OPEN', expiresAt: { lt: new Date(now - OPEN_TRANSFER_GRACE_MS) } },
        data: { status: 'ABORTED' },
    });
    await prisma.cdnTransfer.deleteMany({
        where: { status: { in: ['COMPLETED', 'ABORTED'] }, updatedAt: { lt: new Date(now - FINISHED_RETENTION_MS) } },
    });
    return count;
}

export async function sweepOrphanBlobs(now = Date.now()): Promise<number> {
    const dir = fileManager.getStorageDir();
    let names: string[];
    try {
        names = await fs.readdir(dir);
    } catch (error: any) {
        if (error?.code === 'ENOENT') return 0;
        throw error;
    }

    const candidates: string[] = [];
    for (const name of names) {
        const match = BLOB_FILE.exec(name);
        if (!match) continue; // .cdn-uploads/, revocations.json…
        const stats = await fs.stat(path.join(dir, name)).catch(() => null);
        if (stats?.isFile() && now - stats.mtimeMs > ORPHAN_MIN_AGE_MS) candidates.push(match[1]);
    }

    let removed = 0;
    for (let i = 0; i < candidates.length; i += BATCH) {
        const batch = candidates.slice(i, i + BATCH);
        // Transferts PUIS fichiers, jamais en parallèle : une finalisation
        // passe OPEN → COMPLETED et crée (ou bascule) le StoredFile dans la
        // même transaction, donc l'une des deux lectures la voit forcément.
        const transfers = await prisma.cdnTransfer.findMany({ where: { blobId: { in: batch }, status: 'OPEN' }, select: { blobId: true } });
        const files = await prisma.storedFile.findMany({ where: { blobId: { in: batch } }, select: { blobId: true } });
        // Version préparée d'une demande de signature, conservée après la signature (E_SIGNATURE_FEATURE.md §3.3).
        const signatureBases = await prisma.signatureRequest.findMany({ where: { baseBlobId: { in: batch } }, select: { baseBlobId: true } });
        const referenced = new Set([...files, ...transfers].map((row) => row.blobId));
        for (const row of signatureBases) referenced.add(row.baseBlobId);
        for (const blobId of batch) {
            if (referenced.has(blobId)) continue;
            await fileManager.deleteBlob(blobId);
            removed++;
        }
    }
    return removed;
}

export async function purgeLinkEvents(now = Date.now()): Promise<number> {
    const { count } = await prisma.shareLinkEvent.deleteMany({ where: { createdAt: { lt: new Date(now - LINK_EVENTS_RETENTION_MS) } } });
    return count;
}

async function runOnce(): Promise<void> {
    try {
        const expired = await expireTransfers();
        const orphans = await sweepOrphanBlobs();
        await purgeLinkEvents();
        if (expired || orphans) {
            console.log(`[CdnMaintenance] ${expired} transfert(s) expiré(s), ${orphans} blob(s) orphelin(s) supprimé(s)`);
        }
    } catch (error) {
        console.error('[CdnMaintenance] échec :', error);
    }
}

export function startCdnMaintenance(): NodeJS.Timeout {
    void runOnce();
    const timer = setInterval(runOnce, INTERVAL_MS);
    timer.unref();
    return timer;
}
