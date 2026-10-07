import { io } from '@/websocket/ws.js';
import type { StoredFile } from '@prisma/client';
import { toFileResponse } from './FileManager.js';

/**
 * Diffusion des événements de fichiers et de dossiers.
 *
 * Tout partait sur la room `org:` — que chaque membre rejoint quel que soit
 * l'espace ou la conversation — avec la ligne StoredFile complète : noms
 * déchiffrés des fichiers d'espaces restreints et des pièces jointes de DM,
 * en temps réel, pour toute l'organisation (audit QI10).
 *
 * Seul le gestionnaire de fichiers d'un espace (SpaceFiles.vue) écoute ces
 * événements : ils vont désormais à la room de l'espace, dont les membres
 * lisent déjà ces mêmes lignes via GET /api/spaces/:id/files. Les fichiers
 * hors espace (pièces jointes, déjà annoncées par leur message) ne sont plus
 * diffusés.
 */
export function emitFileEvent(event: 'file-added' | 'file-updated', file: StoredFile): void {
    if (!file.workspaceId) return;
    io.to(`space:${file.workspaceId}`).emit(event, { file: toFileResponse(file) });
}

export function emitFileDeleted(fileId: string, workspaceId: string | null | undefined): void {
    if (!workspaceId) return;
    io.to(`space:${workspaceId}`).emit('file-deleted', { fileId, workspaceId });
}

export function emitFolderEvent(
    event: 'folder-added' | 'folder-updated',
    folder: { workspaceId: string | null },
): void {
    if (!folder.workspaceId) return;
    io.to(`space:${folder.workspaceId}`).emit(event, { folder });
}

export function emitFolderDeleted(folderId: string, workspaceId: string | null | undefined): void {
    if (!workspaceId) return;
    io.to(`space:${workspaceId}`).emit('folder-deleted', { folderId, workspaceId });
}
