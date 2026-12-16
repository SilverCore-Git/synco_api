import type { Db } from '@/services/aiRuntime/conversationDeps.js';

/**
 * Fin de vie des transcriptions d'appel (L19a, CALL_TRANSCRIPTION_FEATURE.md §4.8, §4.9) : suppression avec le salon,
 * suppression d'un dossier par un participant. Fichier sans import de la base : `removeFile` (suppression de la
 * ligne ET du blob chiffré, `fileManager.deleteFile`) est fourni par l'appelant.
 */

type CleanupDb = Pick<Db, 'callTranscript' | 'callTranscriptParticipant' | 'storedFile' | 'folder'>;

const BATCH = 500;

/**
 * Sans la ThreadKey (salon supprimé), les fichiers d'une transcription deviennent illisibles : le dossier est supprimé
 * avec le salon. À appeler AVANT la suppression du salon (les lignes `CallTranscript` partent en cascade avec lui).
 * Les fichiers sont effacés un lot après l'autre ; un échec isolé n'arrête pas le reste.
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
        for (;;) {
            const batch = await db.storedFile.findMany({ where: { threadId: { in: ids } }, select: { id: true }, take: BATCH });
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
        const withFolder = await db.callTranscript.findMany({ where: { threadId: { in: ids }, folderId: { not: null } }, select: { folderId: true }, take: 5000 });
        const folderIds = withFolder.map((t) => t.folderId).filter((id): id is string => !!id);
        if (folderIds.length) folders += (await db.folder.deleteMany({ where: { id: { in: folderIds } } })).count;
    }
    return { files, folders };
}

/**
 * Suppression d'un dossier d'espace (avec ses sous-dossiers) : si l'arbre contient un dossier de transcription, seul un
 * PARTICIPANT peut l'emporter (les dossiers parents gardent les droits ordinaires de l'espace, §4.7).
 * `true` : la suppression est permise.
 */
export async function mayDeleteTranscriptFolders(db: Pick<Db, 'callTranscript' | 'callTranscriptParticipant'>, userId: string, folderIds: string[]): Promise<boolean> {
    const protectedRows = await db.callTranscript.findMany({ where: { folderId: { in: folderIds } }, select: { id: true }, take: 5000 });
    if (protectedRows.length === 0) return true;
    const mine = await db.callTranscriptParticipant.count({ where: { userId, transcriptId: { in: protectedRows.map((t) => t.id) } } });
    return mine === protectedRows.length;
}

/** Dossiers supprimés : les transcriptions qui y pointaient n'ont plus de dossier (l'onglet « Précédentes » le montre). */
export async function forgetTranscriptFolders(db: Pick<Db, 'callTranscript'>, folderIds: string[]): Promise<number> {
    if (folderIds.length === 0) return 0;
    return (await db.callTranscript.updateMany({ where: { folderId: { in: folderIds } }, data: { folderId: null } })).count;
}

/**
 * Cible de résolution des droits pour SUPPRIMER un dossier d'espace : le dossier lui-même seulement s'il est un dossier de
 * transcription d'appel (ses droits propres, posés par l'API, comptent : participants ALLOW, rôles DENY). Tout autre dossier
 * garde la résolution de l'espace : la résolution par dossier donne au créateur toutes les clés de portée espace (dont
 * FILE_DELETE), ce qui laisserait un membre sans FILE_DELETE supprimer un dossier partagé qu'il a créé (revue I4).
 */
export async function folderDeleteTarget(db: Pick<Db, 'callTranscript'>, spaceId: string, folderId: string): Promise<{ spaceId: string; folderId?: string }> {
    const transcript = await db.callTranscript.findFirst({ where: { folderId }, select: { id: true } });
    return transcript ? { spaceId, folderId } : { spaceId };
}
