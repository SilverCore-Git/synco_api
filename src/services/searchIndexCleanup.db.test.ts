import { afterAll, describe, expect, test } from 'bun:test';

/** Avec base : l'empreinte réelle (prisma-field-encryption) retrouve l'entrée par resourceId. */
const { prisma } = await import('@/lib/prisma.js');
const { deleteIndexForMessage, deleteStaleIndexForThread } = await import('./searchIndexCleanup.js');

const T = `r7-${Date.now()}-thread`;
const make = (resourceId: string, keyVersion: number | null) =>
    prisma.encryptedSearchIndex.create({ data: { threadId: T, type: 'MESSAGE', resourceId, encryptedBlob: 'b', iv: 'i', keyVersion } });

afterAll(async () => { await prisma.encryptedSearchIndex.deleteMany({ where: { threadId: T } }); });

describe('index de recherche : empreinte de resourceId', () => {
    test('deleteIndexForMessage retrouve l\'entrée malgré le chiffrement non déterministe', async () => {
        const a = await make('msg-a', 2); await make('msg-a', 2); await make('msg-b', 2);
        expect(a.resourceIdHash).toBeTruthy();
        await deleteIndexForMessage(prisma, T, 'msg-a');
        const left = await prisma.encryptedSearchIndex.findMany({ where: { threadId: T } });
        expect(left.map((r) => r.resourceId)).toEqual(['msg-b']);
    });
    test('rotation : versions inférieures supprimées', async () => {
        await make('msg-c', 1); await make('msg-d', null); await make('msg-e', 3);
        await deleteStaleIndexForThread(prisma, T, 3);
        const left = await prisma.encryptedSearchIndex.findMany({ where: { threadId: T } });
        expect(left.map((r) => r.resourceId).sort()).toEqual(['msg-b', 'msg-e']);
    });
});
