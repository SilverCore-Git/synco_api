import crypto from 'crypto';

export function hash(data: string | Buffer, algorithm = 'sha256'): string 
{
    return crypto
        .createHash(algorithm)
        .update(data)
        .digest('hex');
}
