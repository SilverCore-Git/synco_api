import type { Db } from '@/services/aiRuntime/conversationDeps.js';

/**
 * Fin de vie des transcriptions d'appel (L19a, CALL_TRANSCRIPTION_FEATURE.md §4.8, §4.9) : suppression avec le salon,
 * suppression d'un dossier par un participant. Fichier sans import de la base : `removeFile` (suppression de la
 * ligne ET du blob chiffré, `fileManager.deleteFile`) est fourni par l'appelant.
 */

type CleanupDb = Pick<Db, 'callTranscript' | 'callTranscriptParticipant' | 'storedFile' | 'folder'>;

const BATCH = 500;

/** Profondeur maximale d'une arborescence de dossiers parcourue (comme `resolveFolderOverrides`). */
const TREE_DEPTH = 20;

/** Les dossiers donnés et tous leurs sous-dossiers (largeur d'abord, une requête par niveau). */
export async function folderTreeIds(db: Pick<Db, 'folder'>, rootIds: string[]): Promise<string[]> {
    const seen = new Set(rootIds);
    let frontier = [...seen];
    for (let depth = 0; depth < TREE_DEPTH && frontier.length > 0; depth++) {
        const children = await db.folder.findMany({ where: { parentId: { in: frontier } }, select: { id: true }, take: 20_000 });
        frontier = children.map((c) => c.id).filter((id) => !seen.has(id));
        for (const id of frontier) seen.add(id);
    }
    return [...seen];
}

/** Efface, un lot après l'autre, tous les fichiers qui répondent à `where` ; un échec isolé n'arrête pas le reste. */
async function removeFilesWhere(db: Pick<Db, 'storedFile'>, where: Record<string, unknown>, removeFile: (fileId: string) => Promise<void>): Promise<number> {
    let files = 0;
    for (;;) {
        const batch = await db.storedFile.findMany({ where, select: { id: true }, take: BATCH });
        if (batch.length === 0) break;
        let removed = 0;
        for (const f of batch) {
            try {
                await removeFile(f.id);
                removed++;
            } catch (error) {
                console.error('[call-transcription] fichier non supprimé :', f.id, error instanceof Error ? error.name : 'erreur');
            }
        }
        files += removed;
        if (removed === 0) break; // jamais de boucle sans fin sur un fichier qui ne part pas
    }
    return files;
}

/**
 * Supprime des dossiers avec TOUT ce qu'ils contiennent : sous-dossiers, et tous les fichiers de l'arbre, quel que soit leur
 * `threadId` (un fichier ordinaire déposé là remonterait sinon à la racine de l'espace, `StoredFile.folder` étant en `SetNull`).
 */
export async function deleteFolderTrees(
    db: Pick<Db, 'storedFile' | 'folder'>,
    rootIds: string[],
    removeFile: (fileId: string) => Promise<void>,
): Promise<{ files: number; folders: number }> {
    if (rootIds.length === 0) return { files: 0, folders: 0 };
    const tree = await folderTreeIds(db, rootIds);
    let files = 0;
    for (let i = 0; i < tree.length; i += BATCH) files += await removeFilesWhere(db, { folderId: { in: tree.slice(i, i + BATCH) } }, removeFile);
    let folders = 0;
    for (let i = 0; i < tree.length; i += BATCH) folders += (await db.folder.deleteMany({ where: { id: { in: tree.slice(i, i + BATCH) } } })).count;
    return { files, folders };
}

/**
 * Sans la ThreadKey (salon supprimé), les fichiers d'une transcription deviennent illisibles : le dossier est supprimé
 * avec le salon, avec tout son contenu. À appeler AVANT la suppression du salon (les lignes `CallTranscript` partent en
 * cascade avec lui). Les fichiers sont effacés un lot après l'autre ; un échec isolé n'arrête pas le reste.
 */
export async function deleteTranscriptDataOfThreads(
    db: CleanupDb,
    threadIds: string[],
    removeFile: (fileId: string) => Promise<void>,
): Promise<{ files: number; folders: number }> {
    let files = 0;
    let folders = 0;
    for (let i = 0; i < threadIds.length; i += BATCH) {
        const ids = threadIds.slice(i, i + BATCH);
        files += await removeFilesWhere(db, { threadId: { in: ids } }, removeFile);
        const withFolder = await db.callTranscript.findMany({ where: { threadId: { in: ids }, OR: [{ folderId: { not: null } }, { pendingFolderId: { not: null } }] }, select: { folderId: true, pendingFolderId: true }, take: 5000 });
        const folderIds = withFolder.flatMap((t) => [t.folderId, t.pendingFolderId]).filter((id): id is string => !!id);
        const tree = await deleteFolderTrees(db, folderIds, removeFile);
        files += tree.files;
        folders += tree.folders;
    }
    return { files, folders };
}

/**
 * Suppression d'un dossier d'espace (avec ses sous-dossiers) : si l'arbre contient un dossier de transcription, seul un
 * PARTICIPANT peut l'emporter (les dossiers parents gardent les droits ordinaires de l'espace, §4.7).
 * `true` : la suppression est permise.
 */
export async function mayDeleteTranscriptFolders(db: Pick<Db, 'callTranscript' | 'callTranscriptParticipant'>, userId: string, folderIds: string[]): Promise<boolean> {
    const protectedRows = await db.callTranscript.findMany({ where: { OR: [{ folderId: { in: folderIds } }, { pendingFolderId: { in: folderIds } }] }, select: { id: true }, take: 5000 });
    if (protectedRows.length === 0) return true;
    const mine = await db.callTranscriptParticipant.count({ where: { userId, transcriptId: { in: protectedRows.map((t) => t.id) } } });
    return mine === protectedRows.length;
}

/** Dossiers supprimés : les transcriptions qui y pointaient n'ont plus de dossier (l'onglet « Précédentes » le montre). */
export async function forgetTranscriptFolders(db: Pick<Db, 'callTranscript'>, folderIds: string[]): Promise<number> {
    if (folderIds.length === 0) return 0;
    const done = await db.callTranscript.updateMany({ where: { folderId: { in: folderIds } }, data: { folderId: null } });
    const pending = await db.callTranscript.updateMany({ where: { pendingFolderId: { in: folderIds } }, data: { pendingFolderId: null } });
    return done.count + pending.count;
}

/**
 * Cible de résolution des droits pour SUPPRIMER un dossier d'espace : le dossier lui-même seulement s'il est un dossier de
 * transcription d'appel (ses droits propres, posés par l'API, comptent : participants ALLOW, rôles DENY). Tout autre dossier
 * garde la résolution de l'espace : la résolution par dossier donne au créateur toutes les clés de portée espace (dont
 * FILE_DELETE), ce qui laisserait un membre sans FILE_DELETE supprimer un dossier partagé qu'il a créé (revue I4).
 */
export async function folderDeleteTarget(db: Pick<Db, 'callTranscript'>, spaceId: string, folderId: string): Promise<{ spaceId: string; folderId?: string }> {
    const transcript = await db.callTranscript.findFirst({ where: { OR: [{ folderId }, { pendingFolderId: folderId }] }, select: { id: true } });
    return transcript ? { spaceId, folderId } : { spaceId };
}
