import * as fs from 'fs/promises';
import * as path from 'path';
import crypto from 'crypto';
import { encryptFile } from './FileCrypto';
import { createReadStream } from 'fs';
import { prisma } from '@/lib/prisma';
import { calculateFileHash, hash } from '@/utils/hash';


export interface FileContext {
    ownerId: string;
    orgId: string;
    workspaceId?: string;
    messageId?: string;
    dmMessageId?: string;
}


class FileManager 
{

    private storageDir: string;
    private encryptionKey: Buffer;

    constructor(storageDir: string, encryptionKey: Buffer) 
    {
        if (encryptionKey.length !== 32) 
        {
            throw new Error("La clé de chiffrement doit faire exactement 32 octets.");
        }
        this.storageDir = storageDir;
        this.encryptionKey = encryptionKey;
    }

    public async init(): Promise<void> 
    {
        await fs.mkdir(this.storageDir, { recursive: true });
        console.log(`[FileManager] Initialisé (Storage: ${this.storageDir})`);
    }


    public async storeFile(
        sourceFilePath: string, 
        originalName: string, 
        mimeType: string,
        context: FileContext
    ) 
    {
        const id = crypto.randomUUID();
        const encryptedFilePath = this.getEncryptedPath(id);
        const stats = await fs.stat(sourceFilePath);

        await encryptFile(sourceFilePath, encryptedFilePath, this.encryptionKey);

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
                isEncrypted: true,
                hash: await calculateFileHash(sourceFilePath)
            }
        });

        return fileRecord;

    }

    public async getMetadata(id: string) 
    {

        const metadata = await prisma.storedFile.findUnique({
            where: { id }
        });

        if (!metadata) {
            throw new Error(`[FileManager] Fichier introuvable en base de données : ${id}`);
        }

        return metadata;

    }

    public async updateMetadata (id: string, update: any)
    {

        const updatedMessage = await prisma.message.update({
            where: {
                id: id
            },
            data: {
                files: {
                    set: update.files.map((file: any) => ({ id: file.id }))
                }
            },
            include: {
                sender: true,
                files: true 
            }
        });

        if (!updatedMessage) {
            throw new Error(`[FileManager] Fichier introuvable en base de données : ${id}`);
        }

        return updatedMessage;

    }

    public async getDownloadStream(id: string) 
    {

        const metadata = await this.getMetadata(id);
        const encryptedPath = this.getEncryptedPath(id);

        await fs.access(encryptedPath);

        const fd = await fs.open(encryptedPath, 'r');
        const iv = Buffer.alloc(16);
        await fd.read(iv, 0, 16, 0);
        await fd.close();

        const decipher = crypto.createDecipheriv('aes-256-cbc', this.encryptionKey, iv);

        const readStream = createReadStream(encryptedPath, { 
            start: 16,
            highWaterMark: 1024 * 1024 // Chunk de 1Mo
        });

        return { 
            decryptedStream: readStream.pipe(decipher), 
            originalName: metadata.originalName, 
            mimeType: metadata.mimeType,
            size: Number(metadata.size) // Conversion BigInt -> number pour les headers
        };
    }

    public async deleteFile(id: string): Promise<void> 
    {

        const encryptedFilePath = this.getEncryptedPath(id);

        await prisma.storedFile.delete({ where: { id } });

        try {
            await fs.unlink(encryptedFilePath);
        } catch (err) {
            console.warn(`[FileManager] Le fichier ${id} était déjà absent du disque.`);
        }

    }

    private getEncryptedPath(id: string): string {
        return path.join(this.storageDir, `${id}.enc`);
    }

}


export const fileManager = new FileManager(
    process.env.FM_DATA_DIR || './storage', 
    Buffer.from(process.env.FM_ENCRYPT_KEY!, 'hex')
);