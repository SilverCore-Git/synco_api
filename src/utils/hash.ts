import crypto from 'crypto';
import { createReadStream } from 'fs';

export function hash(data: string | Buffer, algorithm = 'sha256'): string 
{
    return crypto
        .createHash(algorithm)
        .update(data)
        .digest('hex');
}

export async function calculateFileHash(filePath: string): Promise<string> 
{
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = createReadStream(filePath);

        stream.on('data', (data) => hash.update(data));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', (err) => reject(err));
    });
}