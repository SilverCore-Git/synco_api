import type { Db } from '@/services/aiRuntime/conversationDeps.js';

/**
 * Dossiers de transcription d'appel : accès réservé aux PARTICIPANTS de la transcription (L19a, CALL_TRANSCRIPTION_FEATURE.md
 * §4.7, G10). Les droits posés sur le dossier (DENY par rôle, ALLOW par participant) ne suffisent pas : un rôle créé après
 * la finalisation, un membre sans rôle ou le propriétaire de l'org (qui passe outre toute surcharge) retomberaient sur les
 * droits de l'espace (revue I3). Ce contrôle s'ajoute donc à la résolution des droits, pour tout dossier d'une transcription
 * (`folderId` ou `pendingFolderId`), propriétaire d'org compris. Une requête pour les transcriptions, une pour les
 * participations de l'appelant, quel que soit le nombre de dossiers : rien par membre de l'org.
 */
export type TranscriptAccessDb = Pick<Db, 'callTranscript' | 'callTranscriptParticipant'>;

/** Parmi ces dossiers, ceux qui sont des dossiers de transcription dont `userId` n'est PAS participant. */
export async function transcriptFoldersDeniedTo(db: TranscriptAccessDb, userId: string, folderIds: ReadonlyArray<string>): Promise<Set<string>> {
    const denied = new Set<string>();
    const ids = [...new Set(folderIds)];
    if (ids.length === 0) return denied;
    const transcripts = await db.callTranscript.findMany({
        where: { OR: [{ folderId: { in: ids } }, { pendingFolderId: { in: ids } }] },
        select: { id: true, folderId: true, pendingFolderId: true },
        take: 20_000,
    });
    if (transcripts.length === 0) return denied;
    const mine = await db.callTranscriptParticipant.findMany({ where: { userId, transcriptId: { in: transcripts.map((t) => t.id) } }, select: { transcriptId: true } });
    const mineIds = new Set(mine.map((m) => m.transcriptId));
    const wanted = new Set(ids);
    for (const t of transcripts) {
        if (mineIds.has(t.id)) continue;
        for (const f of [t.folderId, t.pendingFolderId]) if (f && wanted.has(f)) denied.add(f);
    }
    return denied;
}

/**
 * Retire d'une arborescence les dossiers de transcription dont `userId` n'est pas participant, leurs sous-dossiers et
 * les fichiers qu'ils contiennent. Sans effet (et sans requête de plus que la première) quand aucun dossier n'en est un.
 */
export async function hideTranscriptFolders<
    F extends { id: string; parentId: string | null },
    S extends { folderId: string | null },
>(db: TranscriptAccessDb, userId: string, folders: F[], files: S[]): Promise<{ folders: F[]; files: S[] }> {
    const candidates = [...folders.map((f) => f.id), ...files.map((f) => f.folderId).filter((id): id is string => !!id)];
    const hidden = await transcriptFoldersDeniedTo(db, userId, candidates);
    if (hidden.size === 0) return { folders, files };
    // Les sous-dossiers d'un dossier caché le sont aussi.
    const byId = new Map(folders.map((f) => [f.id, f]));
    const isHidden = (id: string, depth = 0): boolean => {
        if (hidden.has(id)) return true;
        const parent = byId.get(id)?.parentId;
        return !!parent && depth < 20 && isHidden(parent, depth + 1);
    };
    return {
        folders: folders.filter((f) => !isHidden(f.id)),
        files: files.filter((f) => !f.folderId || !isHidden(f.folderId)),
    };
}
