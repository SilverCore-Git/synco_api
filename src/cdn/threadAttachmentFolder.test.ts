import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { prisma } from '@/lib/prisma.js';
import { attachmentDayFolderName, ensureThreadAttachmentsFolder } from './threadAttachmentFolder.js';

// Intégration contre la base locale (cf. aiSessionsE2ee.test.ts) : fixtures
// propres à chaque exécution, supprimées en cascade avec l'organisation.
const RUN = `taf-${Date.now()}`;
const USER = `${RUN}-user`;
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;
let CATEGORY = '';

const createThread = async (name: string) =>
    prisma.thread.create({ data: { name, type: 'text', index: 0, categoryId: CATEGORY, ownerId: USER, workspaceId: SPACE, membersId: [USER] } });

const createFile = async (folderId: string | null, createdAt: Date, messageId?: string) =>
    (await prisma.storedFile.create({
        data: { originalName: 'f.png', mimeType: 'image/png', size: 1n, hash: 'h', blobId: crypto.randomUUID(), encryptedFileKey: 'k', keyVersion: 1, iv: 'v2:65536:AAAAAAAAAAA=', ownerId: USER, orgId: ORG, workspaceId: SPACE, folderId, createdAt, messageId },
    })).id;

const rootFolders = () => prisma.folder.findMany({ where: { orgId: ORG, parentId: null }, select: { id: true, name: true } });

beforeAll(async () => {
    await prisma.user.create({ data: { id: USER, email: `${USER}@test.local`, name: 'User' } });
    await prisma.organization.create({ data: { id: ORG, ownerId: USER, name: 'Org', features: ['files'] } });
    await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: USER, name: 'Space', membersId: [USER] } });
    CATEGORY = (await prisma.category.create({ data: { name: 'Cat', index: 0, ownerId: USER, workspaceId: SPACE, membersId: [USER] } })).id;
});

afterAll(async () => {
    await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
    await prisma.folder.deleteMany({ where: { orgId: ORG } });
    await prisma.organization.delete({ where: { id: ORG } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.$disconnect();
});

describe('attachmentDayFolderName', () => {
    test('uses the Paris calendar day', () => {
        // 23:30 UTC le 29 septembre = 01:30 le 30 à Paris (UTC+2)
        expect(attachmentDayFolderName(new Date('2026-09-29T23:30:00Z'))).toBe('2026-09-30');
        expect(attachmentDayFolderName(new Date('2026-01-05T10:00:00Z'))).toBe('2026-01-05');
    });
});

describe('ensureThreadAttachmentsFolder', () => {

    test('one folder per thread, one subfolder per day, reused across messages', async () => {
        const thread = await createThread('general');
        const day1 = new Date('2026-09-28T10:00:00Z');
        const day2 = new Date('2026-09-29T10:00:00Z');

        const a = await ensureThreadAttachmentsFolder(thread, ORG, USER, day1);
        const b = await ensureThreadAttachmentsFolder(thread, ORG, USER, day1);
        const c = await ensureThreadAttachmentsFolder(thread, ORG, USER, day2);

        expect(b).toBe(a);
        expect(c).not.toBe(a);

        const roots = (await rootFolders()).filter((f) => f.name === '#general');
        expect(roots.length).toBe(1);

        const days = await prisma.folder.findMany({ where: { parentId: roots[0]!.id }, select: { id: true, name: true } });
        expect(days.map((d) => d.name).sort()).toEqual(['2026-09-28', '2026-09-29']);
        expect((await prisma.thread.findUnique({ where: { id: thread.id } }))?.attachmentsFolderId).toBe(roots[0]!.id);
    });

    test('concurrent messages do not create duplicate folders', async () => {
        const thread = await createThread('rafale');
        const when = new Date('2026-09-29T12:00:00Z');
        const ids = await Promise.all(Array.from({ length: 5 }, () => ensureThreadAttachmentsFolder(thread, ORG, USER, when)));
        expect(new Set(ids).size).toBe(1);
        expect((await rootFolders()).filter((f) => f.name === '#rafale').length).toBe(1);
    });

    test('survives the thread being renamed', async () => {
        const thread = await createThread('avant');
        const when = new Date('2026-09-29T12:00:00Z');
        const first = await ensureThreadAttachmentsFolder(thread, ORG, USER, when);
        const renamed = await prisma.thread.update({ where: { id: thread.id }, data: { name: 'apres' } });
        expect(await ensureThreadAttachmentsFolder(renamed, ORG, USER, when)).toBe(first);
    });

    test('recreates the folder if it was deleted', async () => {
        const thread = await createThread('supprime');
        const when = new Date('2026-09-29T12:00:00Z');
        await ensureThreadAttachmentsFolder(thread, ORG, USER, when);
        const { attachmentsFolderId } = (await prisma.thread.findUnique({ where: { id: thread.id } }))!;
        await prisma.folder.delete({ where: { id: attachmentsFolderId! } });

        const dayId = await ensureThreadAttachmentsFolder(thread, ORG, USER, when);
        const day = await prisma.folder.findUnique({ where: { id: dayId }, select: { parentId: true } });
        expect(day?.parentId).not.toBe(attachmentsFolderId);
        expect((await rootFolders()).filter((f) => f.name === '#supprime').length).toBe(1);
    });

    test('adopts and merges the duplicates left by the old code', async () => {
        const thread = await createThread('legacy');
        const msg = await prisma.message.create({ data: { threadId: thread.id, senderId: USER, content: 'c', nonce: 'n' } });

        // L'ancien code créait un "#legacy" à la racine à chaque message.
        const dup1 = (await prisma.folder.create({ data: { name: '#legacy', orgId: ORG, workspaceId: SPACE, ownerId: USER, createdAt: new Date('2026-09-01T00:00:00Z') } })).id;
        const dup2 = (await prisma.folder.create({ data: { name: '#legacy', orgId: ORG, workspaceId: SPACE, ownerId: USER, createdAt: new Date('2026-09-02T00:00:00Z') } })).id;
        const f1 = await createFile(dup1, new Date('2026-09-01T10:00:00Z'), msg.id);
        const f2 = await createFile(dup2, new Date('2026-09-02T10:00:00Z'), msg.id);
        const f3 = await createFile(dup2, new Date('2026-09-02T11:00:00Z'), msg.id);
        const manual = await createFile(dup1, new Date('2026-09-03T10:00:00Z'));

        await ensureThreadAttachmentsFolder(thread, ORG, USER, new Date('2026-09-29T10:00:00Z'));

        expect((await rootFolders()).filter((f) => f.name === '#legacy').map((f) => f.id)).toEqual([dup1]);

        const days = await prisma.folder.findMany({ where: { parentId: dup1 }, select: { id: true, name: true } });
        const dayOf = async (fileId: string) => {
            const file = await prisma.storedFile.findUnique({ where: { id: fileId }, select: { folderId: true } });
            return days.find((d) => d.id === file?.folderId)?.name;
        };
        expect(await dayOf(f1)).toBe('2026-09-01');
        expect(await dayOf(f2)).toBe('2026-09-02');
        expect(await dayOf(f3)).toBe('2026-09-02');
        // Un fichier déposé à la main (pas une pièce jointe) n'est pas déplacé.
        expect((await prisma.storedFile.findUnique({ where: { id: manual } }))?.folderId).toBe(dup1);
    });

    test('keeps a duplicate that still holds something else', async () => {
        const thread = await createThread('garde');
        await prisma.folder.create({ data: { name: '#garde', orgId: ORG, workspaceId: SPACE, ownerId: USER, createdAt: new Date('2026-09-01T00:00:00Z') } });
        const dup = (await prisma.folder.create({ data: { name: '#garde', orgId: ORG, workspaceId: SPACE, ownerId: USER, createdAt: new Date('2026-09-02T00:00:00Z') } })).id;
        await prisma.folder.create({ data: { name: 'perso', parentId: dup, orgId: ORG, workspaceId: SPACE, ownerId: USER } });

        await ensureThreadAttachmentsFolder(thread, ORG, USER, new Date('2026-09-29T10:00:00Z'));
        expect(await prisma.folder.findUnique({ where: { id: dup } })).not.toBeNull();
    });

});
