import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import express from 'express';
import type { Server } from 'http';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { TOMBSTONE_CACHE_MS, bearerMatches, privacyTombstonesRouter } from '../routes/privacyTombstones.js';
import { subjectHash } from './subjectHash.js';
import {
    TOMBSTONE_LIST_PURPOSE,
    loadTombstoneSigningKey,
    publicKeyOf,
    signTombstoneList,
    verifyTombstoneSignature,
    type SignedTombstoneList,
    type TombstonePayload,
} from './tombstoneList.js';

const vector = JSON.parse(readFileSync(new URL('../../tests/vectors/privacy/tombstones.json', import.meta.url), 'utf8')) as {
    publicKey: string; issuedAt: string; subjects: Array<{ userId: string; hash: string }>; list: SignedTombstoneList;
};
const decode = (list: SignedTombstoneList): TombstonePayload => JSON.parse(Buffer.from(list.payload, 'base64url').toString('utf8')) as TombstonePayload;
const keypair = () => generateKeyPairSync('ed25519').privateKey;

const TOKEN = 'secret-de-test-0123456789'; // check-secrets:allow valeur factice de test
const AUTH = { Authorization: `Bearer ${TOKEN}` };

async function serve(
    fake: FakeDb,
    options: { key: () => KeyObject | null; token?: () => string | null; now?: () => Date },
): Promise<{ url: string; close: () => Promise<void> }> {
    const app = express();
    app.use('/api/internal/privacy', privacyTombstonesRouter({ db: async () => fake.asDb(), token: () => TOKEN, ...options }));
    const server: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    return {
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}/api/internal/privacy/tombstones`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

describe('liste signée des tombstones (R2)', () => {
    test('vecteur partagé avec synco_keyguard : empreintes, signature et contenu', () => {
        for (const s of vector.subjects) expect(subjectHash(s.userId)).toBe(s.hash);
        expect(verifyTombstoneSignature(vector.list, vector.publicKey)).toBe(true);
        expect(decode(vector.list)).toEqual({
            v: 1, purpose: TOMBSTONE_LIST_PURPOSE, issuedAt: vector.issuedAt, hashes: vector.subjects.map((s) => s.hash).sort(),
        });
    });

    test('Ed25519 : une autre clé, une liste modifiée ou une signature altérée ne vérifient pas', () => {
        const key = keypair();
        const list = signTombstoneList(['a'.repeat(64)], new Date(), key);
        expect(verifyTombstoneSignature(list, publicKeyOf(key))).toBe(true);
        expect(verifyTombstoneSignature(list, publicKeyOf(keypair()))).toBe(false);
        const forged = Buffer.from(JSON.stringify({ ...decode(list), hashes: ['b'.repeat(64)] })).toString('base64url');
        expect(verifyTombstoneSignature({ ...list, payload: forged }, publicKeyOf(key))).toBe(false);
        const sig = Buffer.from(list.signature, 'base64url');
        sig[0] = sig[0]! ^ 1;
        expect(verifyTombstoneSignature({ ...list, signature: sig.toString('base64url') }, publicKeyOf(key))).toBe(false);
    });

    test('seulement des empreintes : toute autre valeur est refusée à la signature', () => {
        expect(() => signTombstoneList(['user-123'], new Date(), keypair())).toThrow();
    });

    test('clé de configuration : PKCS#8 Ed25519 en base64 ; vide = absente ; autre algorithme refusé', () => {
        const key = keypair();
        const raw = key.export({ format: 'der', type: 'pkcs8' }).toString('base64');
        expect(publicKeyOf(loadTombstoneSigningKey(raw)!)).toBe(publicKeyOf(key));
        expect(loadTombstoneSigningKey('')).toBeNull();
        expect(loadTombstoneSigningKey(undefined)).toBeNull();
        const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
        expect(() => loadTombstoneSigningKey(ec)).toThrow();
    });

    test('route : liste signée de toutes les tombstones ; 503 sans clé', async () => {
        const fake = new FakeDb();
        fake.seed('deletedSubject', { subjectHash: subjectHash('u1'), deletedAt: fake.now() });
        fake.seed('deletedSubject', { subjectHash: subjectHash('u2'), deletedAt: fake.now() });
        const key = keypair();
        let configured = true;
        const { url, close } = await serve(fake, { key: () => (configured ? key : null), now: () => fake.now() });
        try {
            const res = await fetch(url, { headers: AUTH });
            expect(res.status).toBe(200);
            expect(res.headers.get('cache-control')).toBe('no-store');
            const list = (await res.json()) as SignedTombstoneList;
            expect(verifyTombstoneSignature(list, publicKeyOf(key))).toBe(true);
            expect(decode(list)).toEqual({ v: 1, purpose: TOMBSTONE_LIST_PURPOSE, issuedAt: fake.now().toISOString(), hashes: [subjectHash('u1'), subjectHash('u2')].sort() });
            configured = false;
            // Liste en cache : la clé n'est relue qu'à l'expiration, la route reste 200 dans la fenêtre.
            expect((await fetch(url, { headers: AUTH })).status).toBe(200);
        } finally {
            await close();
        }
        const noKey = await serve(fake, { key: () => null });
        try {
            expect((await fetch(noKey.url, { headers: AUTH })).status).toBe(503);
        } finally {
            await noKey.close();
        }
    });

    test('route : sans secret partagé, ou avec un autre, 401 ; secret non configuré, 503', async () => {
        const fake = new FakeDb();
        const key = keypair();
        const served = await serve(fake, { key: () => key });
        try {
            expect((await fetch(served.url)).status).toBe(401);
            expect((await fetch(served.url, { headers: { Authorization: `Bearer ${TOKEN}x` } })).status).toBe(401);
            expect((await fetch(served.url, { headers: { Authorization: TOKEN } })).status).toBe(401);
            expect((await fetch(served.url, { headers: { Authorization: `Basic ${TOKEN}` } })).status).toBe(401);
            expect((await fetch(served.url, { headers: AUTH })).status).toBe(200);
        } finally {
            await served.close();
        }
        const open = await serve(fake, { key: () => key, token: () => null });
        try {
            expect((await fetch(open.url, { headers: AUTH })).status).toBe(503);
        } finally {
            await open.close();
        }
        expect(bearerMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
        expect(bearerMatches(`Bearer ${TOKEN.slice(1)}`, TOKEN)).toBe(false);
        expect(bearerMatches(undefined, TOKEN)).toBe(false);
    });

    test('route : liste signée gardée 5 minutes, recalculée ensuite', async () => {
        const fake = new FakeDb();
        fake.seed('deletedSubject', { subjectHash: subjectHash('u1'), deletedAt: fake.now() });
        const key = keypair();
        let clock = fake.now().getTime();
        const served = await serve(fake, { key: () => key, now: () => new Date(clock) });
        const hashesOf = async () => decode((await (await fetch(served.url, { headers: AUTH })).json()) as SignedTombstoneList).hashes;
        try {
            expect(await hashesOf()).toHaveLength(1);
            fake.seed('deletedSubject', { subjectHash: subjectHash('u2'), deletedAt: fake.now() });
            clock += TOMBSTONE_CACHE_MS - 1;
            expect(await hashesOf()).toHaveLength(1);
            clock += 1;
            expect(await hashesOf()).toHaveLength(2);
        } finally {
            await served.close();
        }
    });
});
