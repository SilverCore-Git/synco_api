import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import type { AccessResult } from '@/utils/access.js';
import { checkThreadFileTarget } from './threadFileTarget.js';

// Fichiers de transcription d'appel rangés dans un dossier d'espace (L19a, §4.4, §4.7) : qui peut déposer un fichier
// marqué du `threadId` d'un salon (clé du salon), et où.

const O1 = 'org-1';
const S1 = 'space-1';
const T = 'thread-1';
const F = 'folder-1';
const B = 'user-b'; // finaliseur
const C = 'user-c';

let fake: FakeDb;
let allowed: Set<string>;
const access = async (userId: string): Promise<AccessResult> => (allowed.has(userId) ? { ok: true, perm: {} as never } : { ok: false, status: 403, error: 'Unauthorized' });
const target = { orgId: O1, workspaceId: S1, folderId: F, threadId: T };
const check = (user = B, over: Partial<typeof target & { messageId: string; taskId: string; dmMessageId: string }> = {}) =>
    checkThreadFileTarget(fake.asDb(), (u) => access(u), fake.now(), user, { ...target, ...over });

beforeEach(() => {
    fake = new FakeDb();
    allowed = new Set([B, C]);
    fake.seed('workSpace', { id: S1, orgId: O1, membersId: [B, C] });
    fake.seed('thread', { id: T, workspaceId: S1, type: 'vocal' });
    fake.seed('folder', { id: F, orgId: O1, workspaceId: S1, parentId: 'p', ownerId: B });
    fake.seed('callTranscript', { orgId: O1, threadId: T, livekitRoom: T, startedBy: B, startedAt: fake.now(), status: 'finalizing', finalizerUserId: B, finalizerLeaseUntil: new Date(fake.now().getTime() + 60_000), pendingFolderId: F });
});

describe('dépôt d\'un fichier de salon dans un dossier d\'espace', () => {
    test('le finaliseur, bail valide, dans son dossier de l\'espace du salon : permis', async () => {
        expect(await check()).toBeNull();
    });

    test('refus : un autre membre, bail expiré, transcription non finalisée, aucune transcription (échoue sans le test du bail)', async () => {
        expect(await check(C)).toMatchObject({ ok: false, status: 403 });
        fake.advance(61_000);
        expect(await check()).toMatchObject({ ok: false, status: 403 });
        fake.advance(-61_000);
        fake.rows('callTranscript')[0]!.status = 'active';
        expect(await check()).toMatchObject({ ok: false });
        fake.rows('callTranscript').length = 0;
        expect(await check()).toMatchObject({ ok: false });
    });

    test('refus : un dossier qui n\'est pas celui que l\'API a créé pour ce finaliseur, même à lui et dans l\'espace du salon (échoue sans le test du dossier en attente)', async () => {
        fake.seed('folder', { id: 'f-autre', orgId: O1, workspaceId: S1, parentId: 'p', ownerId: B });
        expect(await check(B, { folderId: 'f-autre' })).toMatchObject({ ok: false });
        fake.rows('callTranscript')[0]!.pendingFolderId = null;
        expect(await check()).toMatchObject({ ok: false });
    });

    test('refus : un dossier d\'un autre espace, même créé par le finaliseur et en attente (revue M9)', async () => {
        fake.rows('folder')[0]!.workspaceId = 'space-2';
        expect(await check()).toMatchObject({ ok: false, error: 'Invalid folder' });
    });

    test('refus : sans accès au salon, autre org, autre espace, salon inconnu', async () => {
        allowed.delete(B);
        expect(await check()).toMatchObject({ ok: false });
        allowed.add(B);
        expect(await check(B, { orgId: 'org-2' })).toMatchObject({ ok: false });
        expect(await check(B, { workspaceId: 'space-2' })).toMatchObject({ ok: false });
        expect(await check(B, { threadId: 'inconnu' })).toMatchObject({ ok: false });
    });

    test('refus : dossier d\'un autre, dossier absent, destination combinée (message, MP, tâche)', async () => {
        fake.rows('folder')[0]!.ownerId = C;
        expect(await check()).toMatchObject({ ok: false, error: 'Invalid folder' });
        fake.rows('folder')[0]!.ownerId = B;
        expect(await check(B, { folderId: undefined as never })).toMatchObject({ ok: false });
        for (const over of [{ messageId: 'm' }, { dmMessageId: 'd' }, { taskId: 't' }]) expect(await check(B, over)).toMatchObject({ ok: false });
    });
});
