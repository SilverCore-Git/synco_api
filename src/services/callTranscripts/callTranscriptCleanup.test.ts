import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { deleteTranscriptDataOfThreads, folderDeleteTarget, forgetTranscriptFolders, mayDeleteTranscriptFolders } from './callTranscriptCleanup.js';
import { revokeTranscriptAccessInOrg } from './callTranscriptService.js';

let fake: FakeDb;
const T1 = 'thread-1';
const T2 = 'thread-2';
const A = 'user-a';
const B = 'user-b';

beforeEach(() => {
    fake = new FakeDb();
    for (const [t, f, tid] of [[T1, 'f1', 'tr1'], [T2, 'f2', 'tr2']] as const) {
        fake.seed('folder', { id: f, orgId: 'o', workspaceId: 's', parentId: 'p', ownerId: A });
        fake.seed('callTranscript', { id: tid, orgId: 'o', threadId: t, livekitRoom: t, startedBy: A, startedAt: fake.now(), status: 'done', folderId: f });
        fake.seed('storedFile', { id: `file-${t}-1`, threadId: t, folderId: f });
        fake.seed('storedFile', { id: `file-${t}-2`, threadId: t, folderId: f });
    }
    fake.seed('storedFile', { id: 'autre', threadId: null, folderId: null });
});

describe('suppression avec le salon (4.9)', () => {
    test('les fichiers et le dossier de transcription du salon partent, ceux des autres salons restent', async () => {
        const removed: string[] = [];
        const db = fake.asDb();
        const r = await deleteTranscriptDataOfThreads(db, [T1], async (id) => {
            removed.push(id);
            fake.setTable('storedFile', fake.rows('storedFile').filter((f) => f.id !== id));
        });
        expect(r).toEqual({ files: 2, folders: 1 });
        expect(removed.sort()).toEqual(['file-thread-1-1', 'file-thread-1-2']);
        expect(fake.rows('folder').map((f) => f.id)).toEqual(['f2']);
        expect(fake.rows('storedFile').map((f) => f.id).sort()).toEqual(['autre', 'file-thread-2-1', 'file-thread-2-2']);
    });

    test('un fichier ordinaire (sans threadId) ou un sous-dossier déposé dans le dossier part avec lui, rien ne remonte à la racine (échoue si seuls les fichiers du salon partent)', async () => {
        fake.seed('storedFile', { id: 'intrus', threadId: null, folderId: 'f1' });
        fake.seed('folder', { id: 'f1-sub', orgId: 'o', workspaceId: 's', parentId: 'f1', ownerId: B });
        fake.seed('storedFile', { id: 'intrus-profond', threadId: null, folderId: 'f1-sub' });
        const removed: string[] = [];
        const r = await deleteTranscriptDataOfThreads(fake.asDb(), [T1], async (id) => {
            removed.push(id);
            fake.setTable('storedFile', fake.rows('storedFile').filter((f) => f.id !== id));
        });
        expect(removed.sort()).toEqual(['file-thread-1-1', 'file-thread-1-2', 'intrus', 'intrus-profond']);
        expect(r.folders).toBe(2);
        expect(fake.rows('folder').map((f) => f.id)).toEqual(['f2']);
        expect(fake.rows('storedFile').map((f) => f.id).sort()).toEqual(['autre', 'file-thread-2-1', 'file-thread-2-2']);
    });

    test('le dossier en attente (transcription pas encore finalisée) part aussi avec le salon, avec son contenu', async () => {
        fake.seed('folder', { id: 'fp', orgId: 'o', workspaceId: 's', parentId: 'p', ownerId: A });
        fake.seed('callTranscript', { id: 'tr-p', orgId: 'o', threadId: T1, livekitRoom: T1, startedBy: A, startedAt: fake.now(), status: 'finalizing', pendingFolderId: 'fp' });
        fake.seed('storedFile', { id: 'file-pending', threadId: T1, folderId: 'fp' });
        const r = await deleteTranscriptDataOfThreads(fake.asDb(), [T1], async (id) => void fake.setTable('storedFile', fake.rows('storedFile').filter((f) => f.id !== id)));
        expect(r.folders).toBe(2);
        expect(fake.rows('folder').map((f) => f.id)).toEqual(['f2']);
        expect(fake.rows('storedFile').map((f) => f.id)).not.toContain('file-pending');
    });

    test('un fichier qui ne part pas n\'enferme pas la boucle ; le dossier est tout de même supprimé', async () => {
        const r = await deleteTranscriptDataOfThreads(fake.asDb(), [T1], async () => { throw new Error('disque'); });
        expect(r.files).toBe(0);
        expect(r.folders).toBe(1);
    });
});

describe('suppression d\'un dossier (4.7, 4.8)', () => {
    test('seul un participant emporte un dossier de transcription, même via un dossier parent (échoue sans le contrôle)', async () => {
        fake.seed('callTranscriptParticipant', { transcriptId: 'tr1', userId: A, firstJoinedAt: fake.now() });
        const db = fake.asDb();
        expect(await mayDeleteTranscriptFolders(db, A, ['parent', 'f1'])).toBe(true);
        expect(await mayDeleteTranscriptFolders(db, B, ['parent', 'f1'])).toBe(false);
        expect(await mayDeleteTranscriptFolders(db, B, ['parent', 'sans-transcription'])).toBe(true);
        // deux dossiers de transcription, participant d'un seul : refus
        expect(await mayDeleteTranscriptFolders(db, A, ['f1', 'f2'])).toBe(false);
    });

    test('le dossier en attente compte comme un dossier de transcription : participant seulement, oubli après suppression', async () => {
        fake.seed('callTranscript', { id: 'tr-p', orgId: 'o', threadId: T1, livekitRoom: T1, startedBy: A, startedAt: fake.now(), status: 'finalizing', pendingFolderId: 'fp' });
        fake.seed('callTranscriptParticipant', { transcriptId: 'tr-p', userId: A, firstJoinedAt: fake.now() });
        const db = fake.asDb();
        expect(await mayDeleteTranscriptFolders(db, B, ['fp'])).toBe(false);
        expect(await mayDeleteTranscriptFolders(db, A, ['fp'])).toBe(true);
        expect(await folderDeleteTarget(db, 's', 'fp')).toEqual({ spaceId: 's', folderId: 'fp' });
        expect(await forgetTranscriptFolders(db, ['fp'])).toBe(1);
        expect(fake.rows('callTranscript').find((t) => t.id === 'tr-p')!.pendingFolderId).toBeNull();
    });

    test('les transcriptions qui pointaient vers un dossier supprimé n\'ont plus de dossier', async () => {
        expect(await forgetTranscriptFolders(fake.asDb(), ['f1'])).toBe(1);
        expect(fake.rows('callTranscript').map((t) => t.folderId)).toEqual([null, 'f2']);
        expect(await forgetTranscriptFolders(fake.asDb(), [])).toBe(0);
    });
});

describe('suppression d\'un dossier : cible des droits (revue I4)', () => {
    test('dossier de transcription : résolu sur le dossier ; tout autre dossier : sur l\'espace seulement (échoue si tout passe par le dossier)', async () => {
        const db = fake.asDb();
        expect(await folderDeleteTarget(db, 's', 'f1')).toEqual({ spaceId: 's', folderId: 'f1' });
        expect(await folderDeleteTarget(db, 's', 'dossier-ordinaire')).toEqual({ spaceId: 's' });
    });
});

describe('départ d\'une org (4.9)', () => {
    test('il perd le droit sur les dossiers de CETTE org où il a participé, rien d\'autre', async () => {
        fake.seed('callTranscript', { id: 'tr3', orgId: 'autre-org', threadId: 'x', livekitRoom: 'x', startedBy: A, startedAt: fake.now(), status: 'done', folderId: 'f3' });
        for (const t of ['tr1', 'tr3']) fake.seed('callTranscriptParticipant', { transcriptId: t, userId: B, firstJoinedAt: fake.now() });
        for (const f of ['f1', 'f2', 'f3']) for (const u of [A, B]) fake.seed('folderPermission', { folderId: f, userId: u, permission: 'READ', value: 'ALLOW' });
        expect(await revokeTranscriptAccessInOrg(fake.asDb(), 'o', B)).toBe(1);
        expect(fake.rows('folderPermission').filter((p) => p.userId === B).map((p) => p.folderId).sort()).toEqual(['f2', 'f3']);
        expect(fake.rows('folderPermission').filter((p) => p.userId === A)).toHaveLength(3);
    });
});
