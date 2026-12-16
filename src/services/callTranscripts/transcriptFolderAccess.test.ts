import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { fileContainerAllows } from '@/cdn/fileAccess.js';
import { filterVisibleFileTree, type ResolvedPermissions } from '@/utils/resolvePermission.js';
import { hideTranscriptFolders, transcriptFoldersDeniedTo } from './transcriptFolderAccess.js';

// Dossiers de transcription : réservés aux participants, propriétaire d'org compris (revue I3).

const OWNER = 'org-owner'; // propriétaire de l'org : passe outre toute surcharge de droits
const P = 'participant';
const X = 'membre-sans-role'; // membre de l'espace, pas participant
let fake: FakeDb;

beforeEach(() => {
    fake = new FakeDb();
    fake.seed('callTranscript', { id: 'tr-done', orgId: 'o', threadId: 't1', livekitRoom: 't1', startedBy: P, startedAt: fake.now(), status: 'done', folderId: 'f-done' });
    fake.seed('callTranscript', { id: 'tr-wip', orgId: 'o', threadId: 't2', livekitRoom: 't2', startedBy: P, startedAt: fake.now(), status: 'finalizing', pendingFolderId: 'f-wip' });
    for (const t of ['tr-done', 'tr-wip']) fake.seed('callTranscriptParticipant', { transcriptId: t, userId: P, firstJoinedAt: fake.now() });
});

describe('dossiers refusés à qui n\'est pas participant', () => {
    test('dossier terminé ou en attente : refusé à tous sauf aux participants ; les autres dossiers ne sont pas concernés', async () => {
        const db = fake.asDb();
        expect([...(await transcriptFoldersDeniedTo(db, OWNER, ['f-done', 'f-wip', 'ordinaire']))].sort()).toEqual(['f-done', 'f-wip']);
        expect([...(await transcriptFoldersDeniedTo(db, X, ['f-done']))]).toEqual(['f-done']);
        expect((await transcriptFoldersDeniedTo(db, P, ['f-done', 'f-wip', 'ordinaire'])).size).toBe(0);
        expect((await transcriptFoldersDeniedTo(db, OWNER, [])).size).toBe(0);
    });

    test('participant d\'une autre transcription seulement : refus sur celle-ci', async () => {
        fake.seed('callTranscriptParticipant', { transcriptId: 'tr-done', userId: X, firstJoinedAt: fake.now() });
        const db = fake.asDb();
        expect([...(await transcriptFoldersDeniedTo(db, X, ['f-done', 'f-wip']))]).toEqual(['f-wip']);
    });
});

describe('arbre visible', () => {
    const folders = [
        { id: 'racine', parentId: null, ownerId: OWNER },
        { id: 'f-done', parentId: 'racine', ownerId: P },
        { id: 'f-done-sub', parentId: 'f-done', ownerId: P },
        { id: 'f-wip', parentId: 'racine', ownerId: P },
        { id: 'ordinaire', parentId: 'racine', ownerId: OWNER },
    ];
    const files = [
        { id: 'a', folderId: 'f-done', ownerId: P },
        { id: 'b', folderId: 'f-done-sub', ownerId: P },
        { id: 'c', folderId: 'f-wip', ownerId: P },
        { id: 'd', folderId: 'ordinaire', ownerId: OWNER },
        { id: 'e', folderId: null, ownerId: OWNER },
    ];

    test('le propriétaire de l\'org ne voit ni les dossiers de transcription, ni leurs sous-dossiers, ni leurs fichiers (échoue sans le filtre)', async () => {
        const base = { isOwner: true, permissions: {} as ResolvedPermissions };
        const r = await filterVisibleFileTree(OWNER, 'o', base, folders, files, fake.asDb());
        expect(r.folders.map((f) => f.id)).toEqual(['racine', 'ordinaire']);
        expect(r.files.map((f) => f.id)).toEqual(['d', 'e']);
    });

    test('le participant voit tout', async () => {
        const r = await hideTranscriptFolders(fake.asDb(), P, folders, files);
        expect(r.folders).toHaveLength(5);
        expect(r.files).toHaveLength(5);
    });
});

describe('fichier d\'un dossier de transcription', () => {
    test('refusé à qui n\'est pas participant, même propriétaire de l\'org, avant tout autre contrôle (échoue sans le contrôle)', async () => {
        const file = { id: 'x', folderId: 'f-done', workspaceId: 's', orgId: 'o', ownerId: P };
        expect(await fileContainerAllows(OWNER, file, { isOwner: true }, fake.asDb())).toBe(false);
        expect(await fileContainerAllows(X, file, { isOwner: false }, fake.asDb())).toBe(false);
    });
});
