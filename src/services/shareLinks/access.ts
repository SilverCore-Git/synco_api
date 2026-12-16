import { prisma } from '@/lib/prisma.js';
import { canAccessFolder, canAccessStoredFile } from '@/cdn/fileAccess.js';
import { ORG_OWNER_RANK, getMemberRank } from '@/services/roleService.js';

/**
 * Droits des liens de téléchargement (vibe/features/DOWNLOAD_LINKS_FEATURE.md §4).
 *
 * Partager un fichier ou un dossier : son propriétaire, ou un membre dont le
 * rang est strictement au-dessus de celui du propriétaire — et dans les deux
 * cas qui peut lire l'élément (conteneur compris). Seuls les fichiers et
 * dossiers d'espace sont partageables : une pièce jointe de DM, de salon, de
 * tâche ou de SAV ne sort jamais de sa conversation par un lien.
 *
 * Un lien agit avec les droits de son créateur, réévalués à chaque accès :
 * dès que le créateur ne pourrait plus partager l'élément, le lien ne sert
 * plus rien.
 */

/** Cache des rangs pour la durée d'une requête (un dossier = beaucoup de fichiers). */
export class RankCache {
    private readonly ranks = new Map<string, Promise<number>>();
    rank(orgId: string, userId: string): Promise<number> {
        const key = `${orgId}:${userId}`;
        let rank = this.ranks.get(key);
        if (!rank) {
            rank = getMemberRank(orgId, userId);
            this.ranks.set(key, rank);
        }
        return rank;
    }
}

/** `actorId` est `ownerId`, ou le dépasse strictement dans la hiérarchie de l'org. */
export async function isOwnerOrAbove(actorId: string, ownerId: string, orgId: string, ranks = new RankCache()): Promise<boolean> {
    if (actorId === ownerId) return true;
    const [actor, owner] = await Promise.all([ranks.rank(orgId, actorId), ranks.rank(orgId, ownerId)]);
    return actor >= 0 && actor > owner;
}

/**
 * Membre de l'espace (ou propriétaire de l'org). Exigé en plus du droit de
 * lecture : le propriétaire d'un fichier garde l'accès à son fichier même
 * sorti de l'espace (canAccessStoredFile), mais ne doit plus pouvoir le
 * publier hors de Synco.
 */
async function isInSpace(userId: string, orgId: string, workspaceId: string, ranks: RankCache): Promise<boolean> {
    if ((await ranks.rank(orgId, userId)) === ORG_OWNER_RANK) return true;
    const space = await prisma.workSpace.findFirst({
        where: { id: workspaceId, orgId, OR: [{ ownerId: userId }, { membersId: { has: userId } }] },
        select: { id: true },
    });
    return !!space;
}

export const shareableFileSelect = {
    id: true, ownerId: true, orgId: true, workspaceId: true, folderId: true,
    messageId: true, dmMessageId: true, threadId: true, taskId: true, supportMessageId: true,
} as const;

export type ShareableFile = {
    id: string;
    ownerId: string;
    orgId: string | null;
    workspaceId: string | null;
    folderId: string | null;
    messageId: string | null;
    dmMessageId: string | null;
    taskId: string | null;
    supportMessageId: string | null;
};

/** Fichier du gestionnaire de fichiers d'un espace (pas une pièce jointe). */
export function isFileManagerFile(file: ShareableFile): file is ShareableFile & { orgId: string; workspaceId: string } {
    return !!file.orgId && !!file.workspaceId
        && !file.messageId && !file.dmMessageId && !file.taskId && !file.supportMessageId;
}

export async function canShareFile(userId: string, file: ShareableFile, ranks = new RankCache()): Promise<boolean> {
    if (!isFileManagerFile(file)) return false;
    if (!(await isOwnerOrAbove(userId, file.ownerId, file.orgId, ranks))) return false;
    if (!(await isInSpace(userId, file.orgId, file.workspaceId, ranks))) return false;
    return canAccessStoredFile(userId, file, 'READ');
}

export const shareableFolderSelect = { id: true, ownerId: true, orgId: true, workspaceId: true } as const;

export type ShareableFolder = { id: string; ownerId: string; orgId: string; workspaceId: string | null };

export async function canShareFolder(userId: string, folder: ShareableFolder, ranks = new RankCache()): Promise<boolean> {
    if (!folder.workspaceId) return false;
    if (!(await isOwnerOrAbove(userId, folder.ownerId, folder.orgId, ranks))) return false;
    if (!(await isInSpace(userId, folder.orgId, folder.workspaceId, ranks))) return false;
    return canAccessFolder(userId, folder, 'READ');
}

/** Plafond de sous-dossiers parcourus : borne le coût d'un lien de dossier. */
export const MAX_FOLDER_TREE = 2000;

/** Identifiants du dossier et de tous ses sous-dossiers (même espace). */
export async function folderSubtree(folderId: string, workspaceId: string): Promise<Set<string>> {
    const ids = new Set([folderId]);
    let frontier = [folderId];
    while (frontier.length > 0 && ids.size < MAX_FOLDER_TREE) {
        const children = await prisma.folder.findMany({
            where: { parentId: { in: frontier }, workspaceId },
            select: { id: true },
        });
        frontier = children.map(c => c.id).filter(id => !ids.has(id));
        for (const id of frontier) ids.add(id);
    }
    return ids;
}

/** Le gestionnaire d'un lien : son créateur, ou un membre au-dessus de lui. */
export async function canManageLink(userId: string, link: { createdById: string; orgId: string }, ranks = new RankCache()): Promise<boolean> {
    return isOwnerOrAbove(userId, link.createdById, link.orgId, ranks);
}

export type LinkState = {
    id: string;
    orgId: string;
    createdById: string;
    fileId: string | null;
    folderId: string | null;
    workspaceId: string;
    expiresAt: Date;
    maxDownloads: number | null;
    downloadCount: number;
    revokedAt: Date | null;
    suspendedAt: Date | null;
};

/** Ni révoqué, ni suspendu, ni expiré. */
export function isLinkActive(link: LinkState, now = new Date()): boolean {
    return !link.revokedAt && !link.suspendedAt && link.expiresAt > now;
}

/** Actif, avec des crédits de téléchargement restants. */
export function isLinkLive(link: LinkState, now = new Date()): boolean {
    return isLinkActive(link, now) && (link.maxDownloads === null || link.downloadCount < link.maxDownloads);
}

/**
 * Le lien peut-il encore servir quelque chose ? Organisation ni bannie ni
 * privée du module Fichiers, créateur ni banni ni exclu, et créateur toujours
 * en droit de partager la cible.
 */
export async function isLinkServable(link: LinkState, ranks = new RankCache(), options: { resuming?: boolean } = {}): Promise<boolean> {
    // Une reprise déjà comptée passe même si elle a consommé le dernier crédit.
    if (!(options.resuming ? isLinkActive(link) : isLinkLive(link))) return false;

    const [org, creator] = await Promise.all([
        prisma.organization.findUnique({ where: { id: link.orgId }, select: { bannedAt: true, features: true } }),
        prisma.user.findUnique({ where: { id: link.createdById }, select: { bannedAt: true } }),
    ]);
    if (!org || org.bannedAt || !org.features.includes('files')) return false;
    if (!creator || creator.bannedAt) return false;

    if (link.fileId) {
        const file = await prisma.storedFile.findUnique({ where: { id: link.fileId }, select: shareableFileSelect });
        return !!file && file.workspaceId === link.workspaceId && await canShareFile(link.createdById, file, ranks);
    }
    if (link.folderId) {
        const folder = await prisma.folder.findUnique({ where: { id: link.folderId }, select: shareableFolderSelect });
        return !!folder && folder.workspaceId === link.workspaceId && await canShareFolder(link.createdById, folder, ranks);
    }
    return false;
}

/**
 * Fichiers du lien encore servis : à jour (non `stale`), toujours dans la
 * cible (le fichier lui-même, ou le dossier et ses sous-dossiers) et toujours
 * partageables par le créateur.
 */
export async function servableFileIds(link: LinkState, fileIds: string[], ranks = new RankCache()): Promise<Set<string>> {
    const files = await prisma.storedFile.findMany({ where: { id: { in: fileIds } }, select: shareableFileSelect });
    const subtree = link.folderId ? await folderSubtree(link.folderId, link.workspaceId) : null;

    const allowed = new Set<string>();
    for (const file of files) {
        if (file.workspaceId !== link.workspaceId) continue;
        if (link.fileId ? file.id !== link.fileId : !(file.folderId && subtree!.has(file.folderId))) continue;
        if (await canShareFile(link.createdById, file, ranks)) allowed.add(file.id);
    }
    return allowed;
}
