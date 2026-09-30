import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import {
    UploadSessionStore,
    UploadSessionError,
    MIN_PART_SIZE,
    SESSION_IDLE_TTL_MS,
    computePartCount,
    expectedPartLength,
} from './uploadSessions.js';

let root = '';

const PART = MIN_PART_SIZE;

const baseInit = (size: number, partSize = PART) => ({
    ownerId: 'user-1',
    orgId: 'org-1',
    fileName: 'f.bin',
    size,
    partSize,
    isE2EE: true,
    encryptedFileKey: 'k',
    iv: 'v2:x',
});

const partOf = (data: Buffer, index: number, partSize = PART) =>
    data.subarray(index * partSize, Math.min(data.length, (index + 1) * partSize));

beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'upload-sessions-'));
});

afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
});

describe('géométrie', () => {
    test('nombre et taille des parts', () => {
        expect(computePartCount(0, PART)).toBe(1);
        expect(computePartCount(PART, PART)).toBe(1);
        expect(computePartCount(PART + 1, PART)).toBe(2);
        const s = { size: PART * 2 + 10, partSize: PART, partCount: 3 };
        expect(expectedPartLength(s, 0)).toBe(PART);
        expect(expectedPartLength(s, 2)).toBe(10);
        expect(expectedPartLength({ size: 0, partSize: PART, partCount: 1 }, 0)).toBe(0);
    });

    test('limites refusées', () => {
        expect(() => UploadSessionStore.validateGeometry(-1, PART, 1e9)).toThrow(UploadSessionError);
        expect(() => UploadSessionStore.validateGeometry(100, PART - 1, 1e9)).toThrow(UploadSessionError);
        expect(() => UploadSessionStore.validateGeometry(2e9, PART, 1e9)).toThrow(UploadSessionError);
        expect(() => UploadSessionStore.validateGeometry(PART * 20_000, PART, 1e12)).toThrow(UploadSessionError);
        expect(() => UploadSessionStore.validateGeometry(1e6, PART, 1e9)).not.toThrow();
    });
});

describe('UploadSessionStore', () => {

    test('parts reçues dans le désordre et en parallèle, fichier reconstitué à l\'identique', async () => {
        const store = new UploadSessionStore(path.join(root, 'a'));
        const data = crypto.randomBytes(PART * 4 + 1234);
        let released = 0;
        const session = await store.create(baseInit(data.length), () => { released++; });
        expect(session.partCount).toBe(5);

        await Promise.all([4, 1, 3, 0, 2].map((i) =>
            store.writePart(session, i, Readable.from([partOf(data, i)]))
        ));

        store.beginComplete(session);
        expect((await fs.readFile(session.dataPath)).equals(data)).toBe(true);

        await store.finish(session);
        expect(released).toBe(1);
        expect(() => store.get(session.id, 'user-1')).toThrow(UploadSessionError);
    });

    test('reprise : les parts reçues sont listées, une part renvoyée n\'est comptée qu\'une fois', async () => {
        const store = new UploadSessionStore(path.join(root, 'b'));
        const data = crypto.randomBytes(PART * 3);
        const session = await store.create(baseInit(data.length), () => {});

        await store.writePart(session, 2, Readable.from([partOf(data, 2)]));
        await store.writePart(session, 0, Readable.from([partOf(data, 0)]));
        await store.writePart(session, 0, Readable.from([partOf(data, 0)]));
        expect(store.receivedParts(session)).toEqual([0, 2]);
        expect(session.receivedCount).toBe(2);

        expect(() => store.beginComplete(session)).toThrow(/manquantes/);
        await store.writePart(session, 1, Readable.from([partOf(data, 1)]));
        store.beginComplete(session);
        expect((await fs.readFile(session.dataPath)).equals(data)).toBe(true);
    });

    test('part de mauvaise longueur refusée et non marquée reçue', async () => {
        const store = new UploadSessionStore(path.join(root, 'c'));
        const session = await store.create(baseInit(PART * 2), () => {});

        // Content-Length déclaré incohérent : refus avant lecture.
        await expect(store.writePart(session, 0, Readable.from([Buffer.alloc(10)]), 10)).rejects.toMatchObject({ status: 400 });
        // Corps trop long.
        await expect(store.writePart(session, 0, Readable.from([Buffer.alloc(PART + 1)]))).rejects.toMatchObject({ status: 413 });
        // Corps tronqué.
        await expect(store.writePart(session, 1, Readable.from([Buffer.alloc(PART - 1)]))).rejects.toMatchObject({ status: 400 });
        // Index hors bornes.
        await expect(store.writePart(session, 2, Readable.from([Buffer.alloc(1)]))).rejects.toMatchObject({ status: 400 });

        expect(session.receivedCount).toBe(0);
        expect(session.writing).toBe(0);
    });

    test('fichier vide : une seule part de 0 octet', async () => {
        const store = new UploadSessionStore(path.join(root, 'd'));
        const session = await store.create(baseInit(0), () => {});
        await store.writePart(session, 0, Readable.from([]));
        store.beginComplete(session);
        expect((await fs.stat(session.dataPath)).size).toBe(0);
    });

    test('une session n\'est visible que par son propriétaire', async () => {
        const store = new UploadSessionStore(path.join(root, 'e'));
        const session = await store.create(baseInit(10 * PART), () => {});
        expect(store.get(session.id, 'user-1').id).toBe(session.id);
        expect(() => store.get(session.id, 'user-2')).toThrow(UploadSessionError);
        expect(store.countForUser('user-1')).toBe(1);
        expect(store.countForUser('user-2')).toBe(0);
    });

    test('pas de part acceptée après le début de la finalisation', async () => {
        const store = new UploadSessionStore(path.join(root, 'f'));
        const data = crypto.randomBytes(PART);
        const session = await store.create(baseInit(data.length), () => {});
        await store.writePart(session, 0, Readable.from([data]));
        store.beginComplete(session);
        expect(() => store.beginComplete(session)).toThrow(UploadSessionError);
        await expect(store.writePart(session, 0, Readable.from([data]))).rejects.toMatchObject({ status: 409 });
    });

    test('les sessions inactives sont abandonnées et leur quota libéré', async () => {
        let now = 1_000_000;
        const store = new UploadSessionStore(path.join(root, 'g'), () => now);
        let released = 0;
        const idle = await store.create(baseInit(PART), () => { released++; });
        now += SESSION_IDLE_TTL_MS / 2;
        const active = await store.create(baseInit(PART), () => { released++; });
        now += SESSION_IDLE_TTL_MS / 2 + 1;

        expect(await store.sweepIdle()).toBe(1);
        expect(released).toBe(1);
        expect(() => store.get(idle.id, 'user-1')).toThrow(UploadSessionError);
        expect(store.get(active.id, 'user-1').id).toBe(active.id);
        await expect(fs.access(idle.dataPath)).rejects.toThrow();
    });

});
