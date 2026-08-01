import * as crypto from 'crypto';
import * as fs from 'fs';
import { pipeline } from 'stream/promises';
import { createReadStream, createWriteStream } from 'fs';


// ============================================================================
// Configuration de Sécurité - Constants
// ============================================================================

/**
 * Version du format de chiffrement
 * Permet la compatibilité ascendante si le format change
 */
export const ENCRYPTION_VERSION = 1 as const;

/**
 * Algorithme de chiffrement: AES-256-GCM
 * - Fournit chiffrement + authentification intégrée
 * - Résistant aux attaques de padding oracle (contrairement à CBC)
 * - Recommandé par NIST pour le chiffrement de données sensibles
 */
export const ENCRYPTION_ALGORITHM = 'aes-256-gcm' as const;

/**
 * Longueur de l'IV pour AES-GCM: 12 octets (96 bits)
 * Recommandation NIST pour GCM
 */
export const IV_LENGTH = 12;

/**
 * Longueur du tag d'authentification GCM: 16 octets (128 bits)
 */
export const AUTH_TAG_LENGTH = 16;

/**
 * Longueur du HMAC: 64 octets (512 bits) pour SHA-512
 */
export const HMAC_LENGTH = 64;

/**
 * Longueur de la clé principale: 32 octets (256 bits) pour AES-256
 */
export const KEY_LENGTH = 32;

/**
 * Taille des chunks pour le streaming (1 Mo)
 */
const CHUNK_SIZE = 1024 * 1024;


// ============================================================================
// Types TypeScript Stricts
// ============================================================================

/**
 * Structure des métadonnées de chiffrement stockées avec chaque fichier
 */
export interface EncryptionMetadata {
    version: typeof ENCRYPTION_VERSION;
    iv: Buffer;
    authTag: Buffer;
    hmac: Buffer;
    encryptedDataSize: number;
}

/**
 * Résultat de l'encryption
 */
export interface EncryptionResult {
    metadata: EncryptionMetadata;
    encryptedDataSize: number;
}

/**
 * Clés de chiffrement
 */
export interface EncryptionKeys {
    encryptionKey: Buffer;
    hmacKey: Buffer;
}

/**
 * Erreurs de chiffrement personnalisées
 */
export class CryptoError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CryptoError';
    }
}

export class IntegrityError extends CryptoError {
    constructor(message: string = 'File integrity check failed') {
        super(message);
        this.name = 'IntegrityError';
    }
}

export class AuthenticationError extends CryptoError {
    constructor(message: string = 'Authentication tag verification failed') {
        super(message);
        this.name = 'AuthenticationError';
    }
}

export class KeyError extends CryptoError {
    constructor(message: string = 'Invalid encryption key') {
        super(message);
        this.name = 'KeyError';
    }
}


// ============================================================================
// Génération et Validation des Clés
// ============================================================================

/**
 * Génère une clé cryptographiquement sécurisée
 * @param length - Longueur en octets (par défaut 32 pour AES-256)
 * @returns Buffer contenant la clé aléatoire
 */
export function generateSecureKey(length: number = KEY_LENGTH): Buffer {
    return crypto.randomBytes(length);
}

/**
 * Valide qu'une clé a la bonne longueur
 * @param key - La clé à valider
 * @param expectedLength - Longueur attendue (par défaut KEY_LENGTH)
 * @throws KeyError si la clé est invalide
 */
export function validateKey(key: Buffer, expectedLength: number = KEY_LENGTH): void {
    if (!Buffer.isBuffer(key)) {
        throw new KeyError('Key must be a Buffer');
    }
    if (key.length !== expectedLength) {
        throw new KeyError(`Key must be exactly ${expectedLength} bytes (got ${key.length})`);
    }
}

/**
 * Dérive une clé principale en deux clés distinctes (encryption + HMAC)
 * Utilise HKDF (HMAC-based Extract-and-Expand Key Derivation Function)
 * @param masterKey - Clé principale (32 octets)
 * @returns Objet contenant encryptionKey et hmacKey
 */
export function deriveKeys(masterKey: Buffer): EncryptionKeys {
    validateKey(masterKey, KEY_LENGTH);
    
    // Extraire avec HMAC-SHA512
    const hkdf = crypto.createHmac('sha512', masterKey);
    hkdf.update('file-encryption-key-derivation');
    const extracted = hkdf.digest();
    
    // Expander pour obtenir deux clés de 32 octets
    const encryptionKey = extracted.slice(0, KEY_LENGTH);
    const hmacKey = extracted.slice(KEY_LENGTH, KEY_LENGTH * 2);
    
    return { encryptionKey, hmacKey };
}

/**
 * Génère une clé hex sécurisée pour le .env
 * @returns String hex de 64 caractères (32 octets)
 */
export function generateKeyForEnv(): string {
    return generateSecureKey().toString('hex');
}


// ============================================================================
// Fonctions de Chiffrement/Déchiffrement
// ============================================================================

/**
 * Chiffre un fichier avec AES-256-GCM + HMAC-SHA512
 * Format du fichier de sortie:
 * [version:1][iv:12][authTag:16][hmac:64][encryptedData]
 * 
 * @param inputPath - Chemin du fichier source
 * @param outputPath - Chemin du fichier chiffré
 * @param masterKey - Clé principale (32 octets)
 * @returns Promise<EncryptionResult> avec les métadonnées
 * @throws CryptoError en cas d'erreur
 */
export async function encryptFile(
    inputPath: string,
    outputPath: string,
    masterKey: Buffer
): Promise<EncryptionResult> {
    
    // Validation de la clé
    validateKey(masterKey, KEY_LENGTH);
    
    // Dériver les clés
    const { encryptionKey, hmacKey } = deriveKeys(masterKey);
    
    // Générer IV aléatoire
    const iv = crypto.randomBytes(IV_LENGTH);
    
    // Créer le cipher AES-256-GCM
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, encryptionKey, iv);
    
    // Créer le flux de lecture/écriture
    const readStream = createReadStream(inputPath, { highWaterMark: CHUNK_SIZE });
    const writeStream = createWriteStream(outputPath);
    
    // Écrire l'en-tête: version + iv + placeholders pour tag et HMAC
    writeStream.write(Buffer.from([ENCRYPTION_VERSION]));
    writeStream.write(iv);
    writeStream.write(Buffer.alloc(AUTH_TAG_LENGTH + HMAC_LENGTH));
    
    // Pipeline pour le chiffrement
    const encryptedChunks: Buffer[] = [];
    
    await pipeline(
        readStream,
        cipher,
        async function* (source: AsyncIterable<Buffer>) {
            for await (const chunk of source) {
                encryptedChunks.push(Buffer.from(chunk));
                yield chunk;
            }
        },
        writeStream
    );
    
    // Obtenir le tag d'authentification
    const authTag = cipher.getAuthTag();
    
    // Calculer la taille des données chiffrées
    const encryptedDataSize = encryptedChunks.reduce((sum, chunk) => sum + chunk.length, 0);
    
    // Lire le fichier chiffré pour calculer le HMAC
    const fileData = await fs.promises.readFile(outputPath);
    const dataForHmac = fileData.slice(1 + IV_LENGTH); // Skip version + iv
    
    // Calculer le HMAC
    const hmac = crypto.createHmac('sha512', hmacKey);
    hmac.update(Buffer.from([ENCRYPTION_VERSION]));
    hmac.update(iv);
    hmac.update(authTag);
    hmac.update(dataForHmac.slice(AUTH_TAG_LENGTH + HMAC_LENGTH)); // Skip authTag and hmac placeholder
    const hmacValue = hmac.digest();
    
    // Écrire le tag et le HMAC
    const fd = await fs.promises.open(outputPath, 'r+');
    await fd.write(authTag, 0, authTag.length, 1 + IV_LENGTH);
    await fd.write(hmacValue, 0, hmacValue.length, 1 + IV_LENGTH + AUTH_TAG_LENGTH);
    await fd.close();
    
    const metadata: EncryptionMetadata = {
        version: ENCRYPTION_VERSION,
        iv,
        authTag,
        hmac: hmacValue,
        encryptedDataSize
    };
    
    console.log(`[FileCrypto] Fichier chiffré: ${outputPath} (${encryptedDataSize} octets)`);
    
    return { metadata, encryptedDataSize };
}

/**
 * Déchiffre un fichier chiffré avec AES-256-GCM + HMAC-SHA512
 * 
 * @param inputPath - Chemin du fichier chiffré
 * @param outputPath - Chemin du fichier déchiffré
 * @param masterKey - Clé principale (32 octets)
 * @returns Promise<void>
 * @throws CryptoError, IntegrityError, AuthenticationError en cas d'erreur
 */
export async function decryptFile(
    inputPath: string,
    outputPath: string,
    masterKey: Buffer
): Promise<void> {
    
    // Validation de la clé
    validateKey(masterKey, KEY_LENGTH);
    
    // Dériver les clés
    const { encryptionKey, hmacKey } = deriveKeys(masterKey);
    
    // Lire le fichier chiffré
    const fileData = await fs.promises.readFile(inputPath);
    
    if (fileData.length < 1 + IV_LENGTH + AUTH_TAG_LENGTH + HMAC_LENGTH) {
        throw new CryptoError('File too small to be valid encrypted file');
    }
    
    // Extraire les métadonnées
    let offset = 0;
    const version = fileData.readUInt8(offset);
    offset += 1;
    
    if (version !== ENCRYPTION_VERSION) {
        throw new CryptoError(`Unsupported encryption version: ${version}`);
    }
    
    const iv = fileData.slice(offset, offset + IV_LENGTH);
    offset += IV_LENGTH;
    
    const authTag = fileData.slice(offset, offset + AUTH_TAG_LENGTH);
    offset += AUTH_TAG_LENGTH;
    
    const storedHmac = fileData.slice(offset, offset + HMAC_LENGTH);
    offset += HMAC_LENGTH;
    
    const encryptedData = fileData.slice(offset);
    
    // Vérifier le HMAC
    const hmac = crypto.createHmac('sha512', hmacKey);
    hmac.update(Buffer.from([version]));
    hmac.update(iv);
    hmac.update(authTag);
    hmac.update(encryptedData);
    const computedHmac = hmac.digest();
    
    if (!crypto.timingSafeEqual(storedHmac, computedHmac)) {
        throw new IntegrityError('HMAC verification failed - file may have been tampered with');
    }
    
    // Déchiffrer avec AES-256-GCM
    const decipher = crypto.createDecipheriv(
        ENCRYPTION_ALGORITHM,
        encryptionKey,
        iv
    );
    decipher.setAuthTag(authTag);
    
    // Pipeline pour le déchiffrement
    const readStream = createReadStream(inputPath, {
        start: offset,
        highWaterMark: CHUNK_SIZE
    });
    
    const writeStream = createWriteStream(outputPath);
    
    try {
        await pipeline(readStream, decipher, writeStream);
        console.log(`[FileCrypto] Fichier déchiffré: ${outputPath}`);
    } catch (error) {
        throw new AuthenticationError(
            `GCM authentication failed: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

/**
 * Crée un stream de déchiffrement pour le téléchargement direct
 * (Évite de stocker le fichier déchiffré sur disque)
 * 
 * @param inputPath - Chemin du fichier chiffré
 * @param masterKey - Clé principale (32 octets)
 * @returns Stream de données déchiffrées + métadonnées
 * @throws CryptoError, IntegrityError, AuthenticationError en cas d'erreur
 */
export async function createDecryptStream(
    inputPath: string,
    masterKey: Buffer
): Promise<{ 
    stream: NodeJS.ReadableStream,
    metadata: EncryptionMetadata
}> {
    
    // Validation de la clé
    validateKey(masterKey, KEY_LENGTH);
    
    // Dériver les clés
    const { encryptionKey, hmacKey } = deriveKeys(masterKey);
    
    // Lire et valider l'en-tête
    const fileData = await fs.promises.readFile(inputPath);
    
    if (fileData.length < 1 + IV_LENGTH + AUTH_TAG_LENGTH + HMAC_LENGTH) {
        throw new CryptoError('File too small to be valid encrypted file');
    }
    
    let offset = 0;
    const version = fileData.readUInt8(offset);
    offset += 1;
    
    if (version !== ENCRYPTION_VERSION) {
        throw new CryptoError(`Unsupported encryption version: ${version}`);
    }
    
    const iv = fileData.slice(offset, offset + IV_LENGTH);
    offset += IV_LENGTH;
    
    const authTag = fileData.slice(offset, offset + AUTH_TAG_LENGTH);
    offset += AUTH_TAG_LENGTH;
    
    const storedHmac = fileData.slice(offset, offset + HMAC_LENGTH);
    offset += HMAC_LENGTH;
    
    const encryptedData = fileData.slice(offset);
    
    // Vérifier le HMAC
    const hmac = crypto.createHmac('sha512', hmacKey);
    hmac.update(Buffer.from([version]));
    hmac.update(iv);
    hmac.update(authTag);
    hmac.update(encryptedData);
    const computedHmac = hmac.digest();
    
    if (!crypto.timingSafeEqual(storedHmac, computedHmac)) {
        throw new IntegrityError('HMAC verification failed - file may have been tampered with');
    }
    
    // Créer le decipher
    const decipher = crypto.createDecipheriv(
        ENCRYPTION_ALGORITHM,
        encryptionKey,
        iv
    );
    decipher.setAuthTag(authTag);
    
    // Créer le stream de lecture (sans l'en-tête)
    const readStream = createReadStream(inputPath, {
        start: offset,
        highWaterMark: CHUNK_SIZE
    });
    
    const decryptedStream = readStream.pipe(decipher);
    
    const metadata: EncryptionMetadata = {
        version,
        iv,
        authTag,
        hmac: storedHmac,
        encryptedDataSize: encryptedData.length
    };
    
    return {
        stream: decryptedStream,
        metadata
    };
}


// ============================================================================
// Utilitaires
// ============================================================================

/**
 * Vérifie l'intégrité d'un fichier chiffré sans le déchiffrer
 * 
 * @param filePath - Chemin du fichier chiffré
 * @param masterKey - Clé principale
 * @returns Promise<boolean> - true si le fichier est intègre
 */
export async function verifyFileIntegrity(
    filePath: string,
    masterKey: Buffer
): Promise<boolean> {
    try {
        const { hmacKey } = deriveKeys(masterKey);
        
        const fileData = await fs.promises.readFile(filePath);
        
        if (fileData.length < 1 + IV_LENGTH + AUTH_TAG_LENGTH + HMAC_LENGTH) {
            return false;
        }
        
        let offset = 0;
        const version = fileData.readUInt8(offset);
        offset += 1;
        
        if (version !== ENCRYPTION_VERSION) {
            return false;
        }
        
        const iv = fileData.slice(offset, offset + IV_LENGTH);
        offset += IV_LENGTH;
        
        const authTag = fileData.slice(offset, offset + AUTH_TAG_LENGTH);
        offset += AUTH_TAG_LENGTH;
        
        const storedHmac = fileData.slice(offset, offset + HMAC_LENGTH);
        offset += HMAC_LENGTH;
        
        const encryptedData = fileData.slice(offset);
        
        // Vérifier le HMAC
        const hmac = crypto.createHmac('sha512', hmacKey);
        hmac.update(Buffer.from([version]));
        hmac.update(iv);
        hmac.update(authTag);
        hmac.update(encryptedData);
        const computedHmac = hmac.digest();
        
        return crypto.timingSafeEqual(storedHmac, computedHmac);
        
    } catch {
        return false;
    }
}

/**
 * Hache un fichier pour vérification d'intégrité
 * 
 * @param filePath - Chemin du fichier
 * @param algorithm - Algorithme de hachage (par défaut 'sha256')
 * @returns Promise<string> - Hash hexadécimal
 */
export async function hashFile(
    filePath: string,
    algorithm: string = 'sha256'
): Promise<string> {
    const hash = crypto.createHash(algorithm);
    const stream = createReadStream(filePath, { highWaterMark: CHUNK_SIZE });
    
    for await (const chunk of stream) {
        hash.update(chunk);
    }
    
    return hash.digest('hex');
}

export default {
    encryptFile,
    decryptFile,
    createDecryptStream,
    verifyFileIntegrity,
    hashFile,
    generateSecureKey,
    generateKeyForEnv,
    deriveKeys,
    validateKey,
    ENCRYPTION_VERSION,
    ENCRYPTION_ALGORITHM,
    IV_LENGTH,
    AUTH_TAG_LENGTH,
    HMAC_LENGTH,
    KEY_LENGTH
};
