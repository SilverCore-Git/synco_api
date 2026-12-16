import * as fs from 'fs/promises';
import * as path from 'path';
import type { StoredFile } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { cdnConfig } from './cdnConfig.js';

/**
 * Fichiers stockés : métadonnées en base, contenu sur disque.
 *
 * Tous les fichiers sont chiffrés de bout en bout par le client (format v2
 * par morceaux) et transférés par synco_cdn : l'API n'écrit ni ne lit
 * jamais leur contenu. Elle ne fait que décider (droits, quota), tenir les
 * métadonnées et supprimer les blobs.
 *
 * Un blob vit dans <FM_DATA_DIR>/<blobId>.enc, répertoire partagé avec le
 * CDN (même propriétaire Unix). blobId est distinct de l'id du fichier :
 * remplacer le contenu écrit un nouveau blob, sans changer l'identité du
 * fichier.
 */

export type StoredFileMetadata = StoredFile;

const BLOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class FileNotFoundError extends Error {
    constructor(id: string) {
        super(`Fichier introuvable : ${id}`);
        this.name = 'FileNotFoundError';
    }
}

/** Forme JSON d'un fichier (BigInt → number). */
export function toFileResponse(file: StoredFile) {
    return { ...file, size: Number(file.size) };
}

class FileManager {

    public getStorageDir(): string {
        return cdnConfig().storageDir;
    }

    public async init(): Promise<void> {
        await fs.mkdir(this.getStorageDir(), { recursive: true });
        console.log(`[FileManager] Stockage : ${this.getStorageDir()}`);
    }

    /** Chemin du blob ; refuse tout identifiant qui ne serait pas un UUID canonique. */
    public blobPath(blobId: string): string {
        if (!BLOB_ID.test(blobId)) {
            throw new Error(`Identifiant de blob invalide : ${blobId}`);
        }
        return path.join(this.getStorageDir(), `${blobId}.enc`);
    }

    /** Taille et date de modification (ns) du blob, pour un ticket de téléchargement. */
    public async statBlob(blobId: string): Promise<{ size: number; mtimeNs: bigint } | null> {
        try {
            const stats = await fs.stat(this.blobPath(blobId), { bigint: true });
            return { size: Number(stats.size), mtimeNs: stats.mtimeNs };
        } catch (error: any) {
            if (error?.code === 'ENOENT') return null;
            throw error;
        }
    }

    public async deleteBlob(blobId: string): Promise<void> {
        try {
            await fs.unlink(this.blobPath(blobId));
        } catch (error: any) {
            if (error?.code !== 'ENOENT') {
                console.warn(`[FileManager] Suppression du blob ${blobId} impossible :`, error?.message);
            }
        }
    }

    public async getMetadata(id: string): Promise<StoredFile> {
        const file = typeof id === 'string' && id ? await prisma.storedFile.findUnique({ where: { id } }) : null;
        if (!file) throw new FileNotFoundError(String(id));
        return file;
    }

    /**
     * Met à jour les métadonnées. Avec `expectedFileKey`, l'écriture n'a lieu que si `encryptedFileKey`
     * vaut toujours cette valeur ; sinon renvoie null.
     */
    public async updateMetadata(id: string, update: { originalName?: string; folderId?: string | null; encryptedFileKey?: string }, expectedFileKey?: string): Promise<StoredFile | null> {
        if (expectedFileKey === undefined) return prisma.storedFile.update({ where: { id }, data: update });
        const { count } = await prisma.storedFile.updateMany({ where: { id, encryptedFileKey: expectedFileKey }, data: update });
        return count === 1 ? prisma.storedFile.findUnique({ where: { id } }) : null;
    }

    /** Supprime la ligne puis le blob (un blob orphelin serait de toute façon balayé). */
    public async deleteFile(id: string): Promise<void> {
        const file = await prisma.storedFile.delete({ where: { id }, select: { blobId: true } });
        await this.deleteBlob(file.blobId);
    }
}

export const fileManager = new FileManager();

export default FileManager;
