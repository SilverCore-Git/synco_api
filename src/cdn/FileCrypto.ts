import * as crypto from 'crypto';
import * as fs from 'fs';
import { pipeline } from 'stream/promises';


const ALGORITHM = 'aes-256-cbc';
const IV_LENGTH = 16; 


export async function encryptFile
(inputPath: string, outputPath: string, key: Buffer): Promise<void> 
{

    if (key.length !== 32) 
    {
        throw new Error("La clé doit faire exactement 32 octets.");
    }

    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

    const readStream = fs.createReadStream(inputPath);
    const writeStream = fs.createWriteStream(outputPath);

    writeStream.write(iv);

    await pipeline(readStream, cipher, writeStream);
    console.log(`Fichier chiffré avec succès : ${outputPath}`);

}


export async function decryptFile
(inputPath: string, outputPath: string, key: Buffer): Promise<void> 
{

    if (key.length !== 32) 
    {
        throw new Error("La clé doit faire exactement 32 octets.");
    }

    const readStream = fs.createReadStream(inputPath);
    
    const iv = await new Promise<Buffer>((resolve, reject) => {
        readStream.once('readable', () => {
            const chunk = readStream.read(IV_LENGTH);
            if (chunk && chunk.length === IV_LENGTH) 
            {
                resolve(chunk);
            } 
            else 
            {
                reject(new Error("Le fichier est trop petit ou corrompu (IV introuvable)."));
            }
        });
    });

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    const writeStream = fs.createWriteStream(outputPath);

    await pipeline(readStream, decipher, writeStream);
    console.log(`Fichier déchiffré avec succès : ${outputPath}`);

}