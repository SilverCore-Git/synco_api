import * as fs from 'fs/promises';
import * as path from 'path';
import crypto from 'crypto';
import { encryptFile, decryptFile } from './FileCrypto';
import { createReadStream } from 'fs';


export interface FileMetadata {
    id: string;
    originalName: string;
    mimeType: string;
    size: number;
    createdAt: string;
}


class FileManager 
{

    private storageDir: string;
    private encryptionKey: Buffer;


    constructor (storageDir: string, encryptionKey: Buffer) 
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
        console.log(`[FileManager] FileManager initialisé dans : ${this.storageDir}`);
    }

    public async storeFile(sourceFilePath: string, originalName: string, mimeType: string): Promise<FileMetadata> 
    {
    
        const id = crypto.randomUUID();
        const encryptedFilePath = this.getEncryptedPath(id);
        const metadataFilePath = this.getMetadataPath(id);

        const stats = await fs.stat(sourceFilePath);

        await encryptFile(sourceFilePath, encryptedFilePath, this.encryptionKey);

        const metadata: FileMetadata = {
            id,
            originalName,
            mimeType,
            size: stats.size,
            createdAt: new Date().toISOString()
        };

        await fs.writeFile(metadataFilePath, JSON.stringify(metadata, null, 2), 'utf8');
        
        return metadata;
    
    }

    public async retrieveFile(id: string, destinationPath: string): Promise<void> 
    {
    
        const encryptedFilePath = this.getEncryptedPath(id);
        
        try {
            await fs.access(encryptedFilePath); 
        } catch {
            throw new Error(`[FileManager] Fichier chiffré introuvable pour l'ID : ${id}`);
        }

        await decryptFile(encryptedFilePath, destinationPath, this.encryptionKey);

    }

    public async getMetadata(id: string): Promise<FileMetadata> 
    {
    
        const metadataFilePath = this.getMetadataPath(id);
        
        try {
            const data = await fs.readFile(metadataFilePath, 'utf8');
            return JSON.parse(data) as FileMetadata;
        } catch (error) {
            throw new Error(`[FileManager] Métadonnées introuvables ou corrompues pour l'ID : ${id}`);
        }
    
    }

    public async deleteFile(id: string): Promise<void> 
    {
    
        const encryptedFilePath = this.getEncryptedPath(id);
        const metadataFilePath = this.getMetadataPath(id);

        const results = await Promise.allSettled([
            fs.unlink(encryptedFilePath),
            fs.unlink(metadataFilePath)
        ]);

        const failed = results.filter(r => r.status === 'rejected');
        if (failed.length === 2) 
        {
            throw new Error(`[FileManager] Impossible de supprimer les fichiers pour l'ID : ${id}. Ils n'existent peut-être plus.`);
        }

    }


    public async getDownloadStream(id: string) 
    {

        const metadata = await this.getMetadata(id);
        const encryptedPath = this.getEncryptedPath(id);

        const fd = await fs.open(encryptedPath, 'r');
        const iv = Buffer.alloc(16);
        await fd.read(iv, 0, 16, 0);
        await fd.close();

        const decipher = crypto.createDecipheriv('aes-256-cbc', this.encryptionKey, iv);

        const readStream = createReadStream(encryptedPath, { 
            start: 16,
            highWaterMark: 1024 * 1024
        });

        const decryptedStream = readStream.pipe(decipher);

        return { 
            decryptedStream, 
            originalName: metadata.originalName, 
            mimeType: metadata.mimeType,
            size: metadata.size 
        };
        
    }

    
    private getEncryptedPath(id: string): string 
    {
        return path.join(this.storageDir, `${id}.enc`);
    }

    private getMetadataPath(id: string): string 
    {
        return path.join(this.storageDir, `${id}.meta.json`);
    }

}

export default new FileManager(process.env.FM_DATA_DIR!, Buffer.from(process.env.FM_ENCRYPT_KEY!));