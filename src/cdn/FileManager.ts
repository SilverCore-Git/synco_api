import * as fs from 'fs/promises';
import * as path from 'path';
import crypto from 'crypto';
import {
    encryptFile,
    createDecryptStream,
    verifyFileIntegrity,
    EncryptionMetadata,
    CryptoError,
    IntegrityError
} from './FileCrypto.js';
import { createReadStream } from 'fs';
import { prisma } from '@/lib/prisma.js';
import { calculateFileHash } from '@/utils/hash.js';


// ============================================================================
// Types TypeScript Stricts
// ============================================================================

/**
 * Contexte du fichier pour le stockage
 */
// Sous-ensemble de FileContext utile à updateFileContent : quand isE2EE est
// vrai, le contenu reçu est déjà chiffré côté client (nouvelle DEK + IV à
// chaque sauvegarde, cf. saveContent() dans FileViewer.vue) et ne doit
// jamais être réchiffré côté serveur.
export interface UpdateContentContext {
    isE2EE?: boolean;
    encryptedFileKey?: string;
    keyVersion?: number;
    iv?: string;
}

export interface FileContext {
    ownerId: string;
    orgId: string;
    workspaceId?: string;
    messageId?: string;
    folderId?: string;
    dmMessageId?: string;
    taskId?: string;
    isE2EE?: boolean;
    encryptedFileKey?: string;
    keyVersion?: number;
    iv?: string;
    forceDownload?: boolean;
}

/**
 * Métadonnées d'un fichier stocké
 */
export interface StoredFileMetadata {
    id: string;
    originalName: string;
    mimeType: string;
    size: bigint;
    ownerId: string;
    orgId: string;
    workspaceId?: string;
    messageId?: string;
    dmMessageId?: string;
    folderId?: string;
    isEncrypted: boolean;
    isE2EE: boolean;
    encryptedFileKey?: string | null;
    iv?: string | null;
    hash: string;
    onlyOfficeKey?: string | null;
    forceDownload: boolean;
    createdAt: Date;
    updatedAt: Date;
}

/**
 * Résultat du stockage d'un fichier
 */
export interface StoreFileResult {
    id: string;
    originalName: string;
    mimeType: string;
    size: bigint;
    hash: string;
    isEncrypted: boolean;
    encryptionMetadata?: EncryptionMetadata;
}

/**
 * Résultat du stream de téléchargement
 */
export interface DownloadStreamResult {
    decryptedStream: NodeJS.ReadableStream;
    originalName: string;
    mimeType: string;
    size: number;
}


// ============================================================================
// Classe FileManager - Gestion Sécurisée des Fichiers
// ============================================================================

/**
 * Gestionnaire de fichiers avec chiffrement robuste
 * 
 * Fonctionnalités de sécurité:
 * - Chiffrement AES-256-GCM (confidentialité + authentification)
 * - HMAC-SHA512 pour vérification d'intégrité
 * - Vérification d'intégrité avant déchiffrement
 * - Stockage sécurisé des clés
 * - Validation complète des entrées
 */
class FileManager 
{

    private storageDir: string;
    private encryptionKey: Buffer;

    constructor(storageDir: string, encryptionKey: Buffer) 
    {
        if (!crypto.timingSafeEqual(Buffer.from(encryptionKey), encryptionKey) || encryptionKey.length !== 32) 
        {
            throw new CryptoError("La clé de chiffrement doit faire exactement 32 octets (64 caractères hex).");
        }
        this.storageDir = storageDir;
        this.encryptionKey = encryptionKey;
    }

    /**
     * Initialise le gestionnaire de fichiers
     * Crée le répertoire de stockage si nécessaire
     */
    public async init(): Promise<void> 
    {
        await fs.mkdir(this.storageDir, { recursive: true });
        console.log(`[FileManager] Initialisé (Storage: ${this.storageDir})`);
    }


    /**
     * Stocke un fichier de manière sécurisée
     * 
     * Processus:
     * 1. Génère un ID unique (UUID v4)
     * 2. Chiffre le fichier avec AES-256-GCM + HMAC-SHA512
     * 3. Calcule le hash SHA-256 du fichier original pour intégrité
     * 4. Stocke les métadonnées dans la base de données
     * 
     * @param sourceFilePath - Chemin du fichier source à stocker
     * @param originalName - Nom original du fichier
     * @param mimeType - Type MIME du fichier
     * @param context - Contexte du fichier (propriétaire, organisation, etc.)
     * @returns Promise<StoreFileResult> - Métadonnées du fichier stocké
     * @throws Error si une étape échoue
     */
    public async storeFile(
        sourceFilePath: string, 
        originalName: string, 
        mimeType: string,
        context: FileContext,
        options?: { hash?: string }
    ) : Promise<StoreFileResult> 
    {
        // Validation des entrées
        if (!sourceFilePath || !originalName || !mimeType) {
            throw new CryptoError("Les paramètres sourceFilePath, originalName et mimeType sont requis");
        }
        
        if (!context?.ownerId || !context?.orgId) {
            throw new CryptoError("Le contexte doit contenir ownerId et orgId");
        }

        const id = crypto.randomUUID();
        const encryptedFilePath = this.getEncryptedPath(id);
        
        // Vérifier que le fichier source existe
        const stats = await fs.stat(sourceFilePath);
        
        let encryptedDataSize = stats.size;
        let metadata_crypto = undefined;
        let fileHash: string;

        if (context.isE2EE) {
            // Fichier déjà chiffré par le client : simple déplacement (rename,
            // aucune copie des octets) — le hash est celui fourni par
            // l'appelant s'il l'a déjà calculé, sinon une seule lecture.
            fileHash = options?.hash ?? await calculateFileHash(sourceFilePath);
            await moveFile(sourceFilePath, encryptedFilePath);
        } else {
            // Chiffrement serveur (SSE) - Legacy. Le hash du clair est
            // calculé pendant le chiffrement, sans relecture.
            const result = await encryptFile(
                sourceFilePath, 
                encryptedFilePath, 
                this.encryptionKey
            );
            metadata_crypto = result.metadata;
            encryptedDataSize = result.encryptedDataSize;
            fileHash = result.plaintextHash;

            try {
                await fs.unlink(sourceFilePath);
            } catch (err) {
                console.warn(`[FileManager] Impossible de supprimer le fichier temporaire: ${sourceFilePath}`);
            }
        }

        // Stocker les métadonnées dans la base de données. En cas d'échec, le
        // fichier déjà en place deviendrait orphelin (compté nulle part, jamais
        // supprimé) : on le retire.
        const fileRecord = await prisma.storedFile.create({
            data: {
                id,
                originalName,
                mimeType,
                size: BigInt(stats.size),
                ownerId: context.ownerId,
                orgId: context.orgId,
                workspaceId: context?.workspaceId || undefined,
                messageId: context?.messageId || undefined,
                dmMessageId: context?.dmMessageId || undefined,
                folderId: context?.folderId || undefined,
                taskId: context?.taskId || undefined,
                isEncrypted: !context.isE2EE, // False si E2EE pour indiquer que ce n'est pas le serveur qui l'a chiffré
                isE2EE: context.isE2EE || false,
                encryptedFileKey: context.encryptedFileKey || null,
                keyVersion: context.keyVersion || 1,
                iv: context.iv || null,
                hash: fileHash,
                forceDownload: context.forceDownload || false
            }
        }).catch(async (error) => {
            await fs.unlink(encryptedFilePath).catch(() => {});
            throw error;
        });

        console.log(`[FileManager] Fichier stocké: ${id} (${stats.size} octets -> ${encryptedDataSize} octets chiffrés)`);

        return {
            ...fileRecord,
            encryptionMetadata: metadata_crypto
        };
    }

    /**
     * Met à jour le contenu physique d'un fichier chiffré existant
     * 
     * Processus:
     * 1. Vérifie l'existence des métadonnées
     * 2. Chiffre le nouveau fichier avec AES-256-GCM + HMAC-SHA512
     * 3. Remplace de manière atomique l'ancien fichier
     * 4. Met à jour les métadonnées dans la base de données
     * 
     * @param id - ID du fichier à mettre à jour
     * @param sourceFilePath - Chemin du nouveau fichier non chiffré
     * @param mimeType - Nouveau type MIME (optionnel)
     * @returns Promise<StoredFileMetadata>
     */
    public async updateFileContent(
        id: string,
        sourceFilePath: string,
        mimeType?: string,
        context?: UpdateContentContext
    ): Promise<StoredFileMetadata> {

        if (!id || typeof id !== 'string') {
            throw new CryptoError("L'ID du fichier doit être une chaîne de caractères non vide");
        }

        const metadata = await this.getMetadata(id);
        const encryptedFilePath = this.getEncryptedPath(id);
        const tempEncryptedFilePath = encryptedFilePath + '.tmp';

        const stats = await fs.stat(sourceFilePath);

        try {
            let fileHash: string;
            if (context?.isE2EE) {
                // Contenu déjà chiffré côté client : déplacé tel quel (hash
                // du chiffré, cohérent avec storeFile()), jamais de
                // réchiffrement serveur.
                fileHash = await calculateFileHash(sourceFilePath);
                await moveFile(sourceFilePath, tempEncryptedFilePath);
            } else {
                // Chiffrer le nouveau fichier dans un fichier temporaire ; le
                // hash du clair est calculé pendant le chiffrement.
                const result = await encryptFile(
                    sourceFilePath,
                    tempEncryptedFilePath,
                    this.encryptionKey
                );
                fileHash = result.plaintextHash;
            }

            // Remplacer l'ancien fichier de manière atomique (sur le même système de fichiers)
            await fs.rename(tempEncryptedFilePath, encryptedFilePath);

            // Mettre à jour la base de données
            const updatedFile = await prisma.storedFile.update({
                where: { id },
                data: {
                    size: BigInt(stats.size),
                    hash: fileHash,
                    mimeType: mimeType || metadata.mimeType,
                    ...(context?.isE2EE ? {
                        isE2EE: true,
                        isEncrypted: false,
                        encryptedFileKey: context.encryptedFileKey || null,
                        keyVersion: context.keyVersion || 1,
                        iv: context.iv || null,
                    } : {})
                }
            });

            console.log(`[FileManager] Contenu mis à jour: ${id} (${stats.size} octets)`);
            return updatedFile as StoredFileMetadata;

        } catch (error) {
            // Nettoyer le fichier chiffré temporaire en cas d'erreur
            try {
                await fs.unlink(tempEncryptedFilePath);
            } catch (err) { }
            throw error;
        } finally {
            // Nettoyer le fichier source (déjà déplacé dans le cas E2EE)
            try {
                await fs.unlink(sourceFilePath);
            } catch (err: any) {
                if (err?.code !== 'ENOENT') {
                    console.warn(`[FileManager] Impossible de supprimer le fichier temporaire: ${sourceFilePath}`);
                }
            }
        }
    }

    /**
     * Récupère les métadonnées d'un fichier
     * 
     * @param id - ID du fichier
     * @returns Promise<StoredFileMetadata> - Métadonnées du fichier
     * @throws Error si le fichier n'est pas trouvé
     */
    public async getMetadata(id: string) : Promise<StoredFileMetadata> 
    {
        if (!id || typeof id !== 'string') {
            throw new CryptoError("L'ID du fichier doit être une chaîne de caractères non vide");
        }

        const metadata = await prisma.storedFile.findUnique({
            where: { id }
        });

        if (!metadata) {
            throw new CryptoError(`[FileManager] Fichier introuvable en base de données: ${id}`);
        }

        return metadata as StoredFileMetadata;
    }

    /**
     * Met à jour les métadonnées d'un fichier
     * 
     * @param id - ID du fichier
     * @param metadata - Métadonnées actuelles (pour validation)
     * @param update - Données de mise à jour
     * @returns Promise<StoredFileMetadata> - Métadonnées mises à jour
     * @throws Error si le fichier n'est pas trouvé
     */
    public async updateMetadata (id: string, metadata: any, update: any) : Promise<StoredFileMetadata> 
    {
        if (!id || typeof id !== 'string') {
            throw new CryptoError("L'ID du fichier doit être une chaîne de caractères non vide");
        }

        const updatedFiles = await prisma.storedFile.update({
            where: {
                id
            },
            data: {
                ...metadata,
                ...update
            }
        });

        if (!updatedFiles) {
            throw new CryptoError(`[FileManager] Fichier introuvable en base de données: ${id}`);
        }

        return updatedFiles as StoredFileMetadata;
    }

    /**
     * Récupère un stream de déchiffrement pour télécharger un fichier
     * 
     * Processus de sécurité:
     * 1. Vérifie que le fichier existe sur disque
     * 2. Vérifie l'intégrité du fichier (HMAC + tag GCM)
     * 3. Retourne un stream de déchiffrement
     * 
     * @param id - ID du fichier
     * @returns Promise<DownloadStreamResult> - Stream de déchiffrement + métadonnées
     * @throws IntegrityError si l'intégrité du fichier est compromise
     * @throws Error si le fichier n'est pas trouvé
     */
    public async getDownloadStream(id: string) : Promise<DownloadStreamResult> 
    {
        if (!id || typeof id !== 'string') {
            throw new CryptoError("L'ID du fichier doit être une chaîne de caractères non vide");
        }

        const metadata = await this.getMetadata(id);
        const encryptedPath = this.getEncryptedPath(id);

        // Vérifier que le fichier existe sur disque
        try {
            await fs.access(encryptedPath);
        } catch (err) {
            throw new CryptoError(`[FileManager] Fichier non trouvé sur disque: ${id}`);
        }

        let stream: NodeJS.ReadableStream;

        if (metadata.isE2EE) {
            // Fichier chiffré de bout en bout, on renvoie directement le flux brut
            stream = createReadStream(encryptedPath);
        } else {
            // createDecryptStream vérifie le HMAC avant de déchiffrer (une
            // vérification préalable séparée relisait tout le fichier une
            // fois de plus pour rien).
            try {
                const result = await createDecryptStream(
                    encryptedPath,
                    this.encryptionKey
                );
                stream = result.stream;
            } catch (err) {
                if (err instanceof IntegrityError) {
                    throw new IntegrityError(`Fichier ${id} corrompu ou modifié - intégrité compromise`);
                }
                throw err;
            }
        }

        return { 
            decryptedStream: stream, 
            originalName: metadata.originalName, 
            mimeType: metadata.mimeType,
            size: Number(metadata.size) // Conversion BigInt -> number pour les headers
        };
    }

    /**
     * Vérifie l'intégrité d'un fichier stocké
     * 
     * @param id - ID du fichier
     * @returns Promise<boolean> - true si le fichier est intègre
     */
    public async verifyFile(id: string): Promise<boolean> {
        try {
            const encryptedPath = this.getEncryptedPath(id);
            await fs.access(encryptedPath);
            return await verifyFileIntegrity(encryptedPath, this.encryptionKey);
        } catch {
            return false;
        }
    }

    /**
     * Supprime un fichier de manière sécurisée
     * 
     * @param id - ID du fichier
     * @returns Promise<void>
     */
    public async deleteFile(id: string): Promise<void> 
    {
        if (!id || typeof id !== 'string') {
            throw new CryptoError("L'ID du fichier doit être une chaîne de caractères non vide");
        }

        const encryptedFilePath = this.getEncryptedPath(id);

        // Supprimer la référence en base de données
        await prisma.storedFile.delete({ where: { id } });

        // Supprimer le fichier physique
        try {
            await fs.unlink(encryptedFilePath);
            console.log(`[FileManager] Fichier supprimé: ${id}`);
        } catch (err) {
            console.warn(`[FileManager] Le fichier ${id} était déjà absent du disque.`);
        }
    }

    /**
     * Chemin sur disque du fichier stocké — servi tel quel (avec Range) pour
     * les fichiers E2EE, dont les octets sont déjà ceux attendus par le client.
     */
    public getStoredFilePath(id: string): string {
        return this.getEncryptedPath(id);
    }

    /**
     * Répertoire de stockage (les uploads par morceaux y assemblent leurs
     * fichiers pour que l'étape finale soit un simple rename, même système
     * de fichiers garanti).
     */
    public getStorageDir(): string {
        return this.storageDir;
    }

    /**
     * Génère un chemin de fichier chiffré
     * 
     * @param id - ID du fichier
     * @returns string - Chemin complet du fichier chiffré
     */
    private getEncryptedPath(id: string): string {
        return path.join(this.storageDir, `${id}.enc`);
    }

}


/**
 * Déplace un fichier : rename (aucune copie) sur le même système de fichiers,
 * copie + suppression sinon (EXDEV, ex. temp/ et stockage sur deux volumes).
 */
export async function moveFile(from: string, to: string): Promise<void> {
    try {
        await fs.rename(from, to);
    } catch (err: any) {
        if (err?.code !== 'EXDEV') throw err;
        await fs.copyFile(from, to);
        await fs.unlink(from).catch(() => {});
    }
}


// ============================================================================
// Instance Singleton
// ============================================================================

/**
 * Validation de la clé de chiffrement au démarrage
 */
function validateEncryptionKey(key: string | undefined): Buffer {
    if (!key) {
        throw new CryptoError(
            "FM_ENCRYPT_KEY est requis dans les variables d'environnement. " +
            "Générez une clé sécurisée avec: openssl rand -hex 32"
        );
    }
    
    const buffer = Buffer.from(key, 'hex');
    
    if (buffer.length !== 32) {
        throw new CryptoError(
            `FM_ENCRYPT_KEY doit être de 64 caractères hex (32 octets). ` +
            `Actuellement: ${buffer.length} octets`
        );
    }
    
    return buffer;
}

/**
 * Instance singleton du FileManager
 * Initialisée avec les paramètres de l'environnement
 */
export const fileManager = new FileManager(
    process.env.FM_DATA_DIR || './storage', 
    validateEncryptionKey(process.env.FM_ENCRYPT_KEY)
);

export default FileManager;
