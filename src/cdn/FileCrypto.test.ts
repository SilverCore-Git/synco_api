import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
    encryptFile,
    decryptFile,
    createDecryptStream,
    verifyFileIntegrity,
    deriveKeys,
    ENCRYPTION_VERSION,
    IV_LENGTH,
    IntegrityError,
} from './FileCrypto.js';

const KEY = crypto.randomBytes(32);
let dir = '';

const streamToBuffer = async (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
};

// Reproduction de l'ancienne implémentation (tout en mémoire) : les fichiers
// déjà stockés ont été écrits par elle et doivent rester lisibles.
const legacyEncrypt = (plain: Buffer, masterKey: Buffer): Buffer => {
    const { encryptionKey, hmacKey } = deriveKeys(masterKey);
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const hmac = crypto.createHmac('sha512', hmacKey)
        .update(Buffer.from([ENCRYPTION_VERSION])).update(iv).update(authTag).update(data).digest();
    return Buffer.concat([Buffer.from([ENCRYPTION_VERSION]), iv, authTag, hmac, data]);
};

beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filecrypto-'));
});

afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
});

describe('FileCrypto (streaming)', () => {

    // Plusieurs tailles, dont une qui dépasse CHUNK_SIZE (1 Mo) et une vide.
    for (const size of [0, 17, 1024 * 1024 * 3 + 5]) {
        test(`aller-retour ${size} octets`, async () => {
            const plain = crypto.randomBytes(size);
            const src = path.join(dir, `src-${size}`);
            const enc = path.join(dir, `enc-${size}`);
            const out = path.join(dir, `out-${size}`);
            await fs.writeFile(src, plain);

            const { encryptedDataSize, plaintextHash } = await encryptFile(src, enc, KEY);
            expect(encryptedDataSize).toBe(size);
            expect(plaintextHash).toBe(crypto.createHash('sha256').update(plain).digest('hex'));
            expect(await verifyFileIntegrity(enc, KEY)).toBe(true);

            const { stream } = await createDecryptStream(enc, KEY);
            expect((await streamToBuffer(stream)).equals(plain)).toBe(true);

            await decryptFile(enc, out, KEY);
            expect((await fs.readFile(out)).equals(plain)).toBe(true);
        });
    }

    test("un fichier écrit par l'ancienne implémentation reste lisible", async () => {
        const plain = crypto.randomBytes(2 * 1024 * 1024 + 123);
        const enc = path.join(dir, 'legacy.enc');
        await fs.writeFile(enc, legacyEncrypt(plain, KEY));

        expect(await verifyFileIntegrity(enc, KEY)).toBe(true);
        const { stream } = await createDecryptStream(enc, KEY);
        expect((await streamToBuffer(stream)).equals(plain)).toBe(true);
    });

    test('une altération des données est détectée par le HMAC', async () => {
        const src = path.join(dir, 'tamper-src');
        const enc = path.join(dir, 'tamper.enc');
        await fs.writeFile(src, crypto.randomBytes(4096));
        await encryptFile(src, enc, KEY);

        const bytes = await fs.readFile(enc);
        bytes[bytes.length - 1] ^= 0xff;
        await fs.writeFile(enc, bytes);

        expect(await verifyFileIntegrity(enc, KEY)).toBe(false);
        await expect(createDecryptStream(enc, KEY)).rejects.toBeInstanceOf(IntegrityError);
    });

    test('une mauvaise clé est refusée', async () => {
        const src = path.join(dir, 'key-src');
        const enc = path.join(dir, 'key.enc');
        await fs.writeFile(src, crypto.randomBytes(100));
        await encryptFile(src, enc, KEY);
        expect(await verifyFileIntegrity(enc, crypto.randomBytes(32))).toBe(false);
    });

});
