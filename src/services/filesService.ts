import { prisma } from '@/lib/prisma.js';
import getPermission, { type PermissionResult } from '@/utils/getPermission.js';
import { filterVisibleFileTree } from '@/utils/resolvePermission.js';
import { isSpaceMember } from '@/utils/access.js';
import { emitFileDeleted, emitFolderEvent, emitFolderDeleted } from '@/cdn/fileEvents.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import { Prisma } from '@prisma/client';
import { fileManager } from '@/cdn/FileManager.js';
import { io } from '@/websocket/ws.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { folderDeleteTarget, forgetTranscriptFolders, mayDeleteTranscriptFolders } from './callTranscripts/callTranscriptCleanup.js';

/**
 * Fichiers et dossiers d'un espace : logique extraite de `routes/spaces.ts` (L15g) pour que les routes et
 * les outils de l'agent partagent les mêmes contrôles de droits. Messages et statuts d'erreur inchangés.
 * Le contenu des fichiers est chiffré de bout en bout : ce service ne lit jamais le clair (métadonnées seulement).
 */

const UNAUTHORIZED = 'Unauthorized';
const NOT_SPACE_MEMBER = "Unauthorized: vous n'êtes pas membre de cet espace";

/** Module Fichiers actif pour l'org : mêmes règles et mêmes messages que le middleware `checkFilesEnabled`. */
export async function ensureFilesEnabled(orgId: string): Promise<ServiceResult<null>> {
    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) return fail(404, 'Organisation non trouvée.');

    let activeModules: unknown = org.activeModules ?? {};
    if (typeof activeModules === 'string') {
        try { activeModules = JSON.parse(activeModules); } catch { activeModules = {}; }
    }
    const features = (org.features as string[]) || [];
    if (!features.includes('files')) return fail(403, "Le module Fichiers a été désactivé par l'administrateur pour cette organisation.");
    if ((activeModules as { files?: unknown } | null)?.files === false) return fail(403, "Le module Fichiers n'est pas activé pour cette organisation.");
    return ok(null);
}

/** Droits de base dans l'espace : membre de l'org ET de l'espace (audit P7). */
async function spacePerm(userId: string, spaceId: string): Promise<ServiceResult<PermissionResult>> {
    const perm = await getPermission(userId, { spaceId });
    if (!perm) return fail(403, UNAUTHORIZED);
    if (!(await isSpaceMember(userId, spaceId, perm))) return fail(403, NOT_SPACE_MEMBER);
    return ok(perm);
}

const withNumberSize = <T extends { size: bigint | number }>(file: T): Omit<T, 'size'> & { size: number } =>
    ({ ...file, size: typeof file.size === 'bigint' ? Number(file.size) : file.size });

/** `undefined` ou `'root'` : racine ; sinon identifiant du dossier. */
const folderTarget = (value: string | null | undefined): string | null => (!value || value === 'root' ? null : value);

// ---------------------------------------------------------------------------
// Lectures
// ---------------------------------------------------------------------------

export interface ListSpaceFilesOptions {
    /** Limite les fichiers à ce dossier (`null` : racine). Les dossiers renvoyés restent ceux de tout l'espace. */
    folderId?: string | null;
}

/** GET /spaces/:spaceId/files : dossiers et fichiers visibles de l'utilisateur. */
export async function listSpaceFiles(userId: string, spaceId: string, options: ListSpaceFilesOptions = {}) {
    const base = await spacePerm(userId, spaceId);
    if (!base.ok) return base;
    const perm = base.data;
    if (!perm.permissions['VIEW']) return fail(403, UNAUTHORIZED);

    const [allFolders, allFiles, space] = await Promise.all([
        prisma.folder.findMany({
            where: { workspaceId: spaceId },
            include: { _count: { select: { folderPermissions: true } } },
        }).then(f => f.sort((a, b) => a.name.localeCompare(b.name))),
        prisma.storedFile.findMany({
            where: { workspaceId: spaceId, ...(options.folderId !== undefined ? { folderId: options.folderId } : {}) },
            include: { _count: { select: { filePermissions: true } } },
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        }),
        prisma.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } }),
    ]);

    // « Aucun accès » posé dans Gérer les accès : l'élément (et, pour un dossier, son contenu) disparaît de la liste.
    const { folders, files } = space
        ? await filterVisibleFileTree(userId, space.orgId, perm, allFolders, allFiles)
        : { folders: [], files: [] };

    return ok({ folders, files: files.map(withNumberSize) });
}

// ---------------------------------------------------------------------------
// Recherche bornée par nom (outils de l'agent : coût plafonné, jamais la liste entière)
// ---------------------------------------------------------------------------

/** Fichiers lus au plus par espace (les plus récents) ; au-delà, `truncated`. */
export const FILE_SCAN_DEFAULT = 1000;
/** Dossiers lus au plus par espace : sans eux l'héritage des « Aucun accès » ne se calcule pas, donc refus total au-delà. */
export const FOLDER_SCAN_MAX = 2000;

const SCAN_FILE_SELECT = {
    id: true, originalName: true, mimeType: true, createdAt: true, ownerId: true, orgId: true, workspaceId: true,
    messageId: true, dmMessageId: true, threadId: true, taskId: true, supportMessageId: true, folderId: true,
} as const;
const SCAN_FOLDER_SELECT = { id: true, name: true, parentId: true, ownerId: true, orgId: true, workspaceId: true, createdAt: true } as const;

export type ScannedFile = Prisma.StoredFileGetPayload<{ select: typeof SCAN_FILE_SELECT }>;
export type ScannedFolder = Prisma.FolderGetPayload<{ select: typeof SCAN_FOLDER_SELECT }>;
export interface ScannedFiles { files: ScannedFile[]; folders: ScannedFolder[]; truncated: boolean; scanned: number }

/**
 * Fichiers et dossiers d'un espace dont le nom correspond (`match`), visibles de l'utilisateur. Les noms sont
 * chiffrés au repos : lecture bornée (`scan` fichiers les plus récents, select minimal), filtre par nom en mémoire,
 * puis le même `filterVisibleFileTree` que `listSpaceFiles` sur les seuls candidats (« Aucun accès » compris).
 * Le contrôle du conteneur (salon privé, MP, tâche) reste à faire par l'appelant (`canAccessStoredFile`).
 */
export async function scanSpaceFiles(userId: string, spaceId: string, match: (name: string) => boolean, scan: number = FILE_SCAN_DEFAULT): Promise<ServiceResult<ScannedFiles>> {
    const base = await spacePerm(userId, spaceId);
    if (!base.ok) return base;
    const perm = base.data;
    if (!perm.permissions['VIEW']) return fail(403, UNAUTHORIZED);
    const space = await prisma.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } });
    if (!space) return fail(404, 'WorkSpace not found');

    const [allFolders, rows] = await Promise.all([
        prisma.folder.findMany({ where: { workspaceId: spaceId }, select: SCAN_FOLDER_SELECT, take: FOLDER_SCAN_MAX + 1 }),
        scan > 0
            ? prisma.storedFile.findMany({ where: { workspaceId: spaceId }, select: SCAN_FILE_SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: scan + 1 })
            : Promise.resolve([] as ScannedFile[]),
    ]);
    // Arbre incomplet : un ancêtre manquant ferait perdre un « Aucun accès » hérité. On refuse de répondre.
    if (allFolders.length > FOLDER_SCAN_MAX) return ok({ files: [], folders: [], truncated: true, scanned: 0 });
    const files = rows.slice(0, scan);
    const matched = files.filter(f => match(f.originalName));
    const visible = await filterVisibleFileTree(userId, space.orgId, perm, allFolders, matched);
    return ok({
        files: visible.files,
        folders: visible.folders.filter(f => match(f.name)),
        truncated: rows.length > scan,
        scanned: files.length,
    });
}

/**
 * Fichiers et dossiers d'ORGANISATION (hors espace) dont le nom correspond : fichiers rangés dans un dossier
 * d'org (jamais une pièce jointe de message, de MP, de tâche ou de ticket) et dossiers d'org. Lecture bornée ;
 * aucun contrôle de droit ici : l'appelant applique `canAccessStoredFile` / `canAccessFolder` à chaque candidat.
 */
export async function scanOrgLevelFiles(userId: string, orgId: string, match: (name: string) => boolean, scan: number = FILE_SCAN_DEFAULT): Promise<ServiceResult<ScannedFiles>> {
    if (!(await getPermission(userId, { orgId }))) return fail(403, "Vous n'êtes pas membre de cette organisation.");
    const [folders, rows] = await Promise.all([
        prisma.folder.findMany({ where: { orgId, workspaceId: null }, select: SCAN_FOLDER_SELECT, orderBy: { createdAt: 'desc' }, take: FOLDER_SCAN_MAX + 1 }),
        scan > 0
            ? prisma.storedFile.findMany({
                where: { orgId, workspaceId: null, folderId: { not: null }, messageId: null, dmMessageId: null, taskId: null, supportMessageId: null },
                select: SCAN_FILE_SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: scan + 1,
            })
            : Promise.resolve([] as ScannedFile[]),
    ]);
    const files = rows.slice(0, scan);
    return ok({
        files: files.filter(f => match(f.originalName)),
        folders: folders.slice(0, FOLDER_SCAN_MAX).filter(f => match(f.name)),
        truncated: rows.length > scan || folders.length > FOLDER_SCAN_MAX,
        scanned: files.length,
    });
}

export interface ListFoldersOptions {
    /** Sous-dossiers de ce dossier ; absent : dossiers de la racine (comportement de la route). */
    parentId?: string;
    /** Plafond de dossiers renvoyés (les outils bornent leurs résultats). */
    take?: number;
}

/** GET /spaces/:spaceId/folders : dossiers de la racine (ou d'un dossier), visibles de l'utilisateur. */
export async function listFolders(userId: string, spaceId: string, options: ListFoldersOptions = {}) {
    const base = await spacePerm(userId, spaceId);
    if (!base.ok) return base;
    const perm = base.data;
    if (!perm.permissions['VIEW']) return fail(403, UNAUTHORIZED);

    const space = await prisma.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } });
    if (!space) return ok([]);
    // Avec `parentId`, la visibilité se calcule sur tout l'arbre : un dossier dont un ancêtre est masqué l'est aussi.
    const scope = options.parentId
        ? await prisma.folder.findMany({ where: { workspaceId: spaceId } })
        : await prisma.folder.findMany({ where: { workspaceId: spaceId, parentId: null } });
    const visible = await filterVisibleFileTree(userId, space.orgId, perm, scope, []);
    const folders = visible.folders.filter(f => f.parentId === (options.parentId ?? null));

    folders.sort((a, b) => a.name.localeCompare(b.name));
    return ok(options.take ? folders.slice(0, options.take) : folders);
}

/** GET /spaces/:spaceId/files/:fileId/messages : messages (salons et MP) qui citent le fichier. */
export async function listFileReferences(userId: string, spaceId: string, fileId: string, options: { take?: number } = {}) {
    const base = await spacePerm(userId, spaceId);
    if (!base.ok) return base;
    const perm = base.data;

    const file = await prisma.storedFile.findUnique({ where: { id: fileId, workspaceId: spaceId } });
    if (!file) return fail(404, 'File not found');

    const threadMessages = await prisma.message.findMany({
        where: {
            files: { some: { id: fileId } },
            thread: {
                workspaceId: spaceId,
                // Règle P6 : un salon privé n'est lisible que par ses membres (audit QA1).
                ...(perm.isOwner ? {} : { OR: [{ isPrivate: false }, { membersId: { has: userId } }] }),
            },
        },
        include: {
            // Liste blanche obligatoire : `sender: true` renvoyait encryptedPrivateKey, keyIv et pinSalt (audit QA1).
            sender: { select: PUBLIC_USER_SELECT },
            thread: { select: { id: true, name: true, isPrivate: true, workspaceId: true } },
            reactions: { include: { user: { select: { id: true, name: true, avatarUrl: true } } } },
        },
        orderBy: { createdAt: 'desc' },
        ...(options.take ? { take: options.take } : {}),
    });

    const dmMessages = await prisma.dMMessage.findMany({
        where: {
            files: { some: { id: fileId } },
            OR: [{ senderId: userId }, { recipientId: userId }],
        },
        include: {
            sender: { select: PUBLIC_USER_SELECT },
            recipient: { select: PUBLIC_USER_SELECT },
            reactions: { include: { user: { select: { id: true, name: true, avatarUrl: true } } } },
        },
        orderBy: { createdAt: 'desc' },
        ...(options.take ? { take: options.take } : {}),
    });

    return ok({ threadMessages, dmMessages, file });
}

export type OrgFilesSort = 'size' | 'date';

export interface ListOrgFilesOptions {
    sort?: OrgFilesSort;
    /** Identifiant du dernier fichier de la page précédente. */
    cursor?: string;
    /** Absent : tous les fichiers (comportement de la route). */
    take?: number;
}

/** GET /orgs/:orgId/files : stockage de toute l'org (ORG_STORAGE). `orgId` doit venir d'un contexte de confiance. */
export async function listOrgFiles(userId: string, orgId: string, options: ListOrgFilesOptions = {}) {
    const perm = await getPermission(userId, { orgId });
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_STORAGE'])) {
        return fail(403, 'Unauthorized: only admins can view all files');
    }
    const paged = options.take !== undefined;
    const files = await prisma.storedFile.findMany({
        where: { orgId },
        orderBy: options.sort === 'size' ? [{ size: 'desc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'asc' }],
        ...(paged ? { take: options.take! + 1 } : {}),
        ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
    });
    const hasMore = paged && files.length > options.take!;
    const page = hasMore ? files.slice(0, options.take) : files;
    return ok({ files: page.map(withNumberSize), hasMore });
}

// ---------------------------------------------------------------------------
// Écritures
// ---------------------------------------------------------------------------

/** DELETE /spaces/:spaceId/files/:fileId. Chacun supprime ses fichiers ; FILE_DELETE porte sur ceux des autres. */
export async function deleteFile(userId: string, spaceId: string, fileId: string): Promise<ServiceResult<{ fileId: string }>> {
    const base = await spacePerm(userId, spaceId);
    if (!base.ok) return base;

    const file = await prisma.storedFile.findUnique({ where: { id: fileId, workspaceId: spaceId } });
    if (!file) return fail(404, 'File not found');
    if (file.ownerId !== userId && !base.data.permissions['FILE_DELETE']) return fail(403, UNAUTHORIZED);

    // Ligne et blob sur disque
    await fileManager.deleteFile(fileId);
    emitFileDeleted(fileId, spaceId);
    return ok({ fileId });
}

export interface MoveOptions {
    /**
     * Refuse un déplacement qui change les dossiers à droits propres traversés (le fichier gagnerait ou
     * perdrait des accès) : réservé aux outils, la route laisse l'utilisateur décider.
     */
    guardAccessScope?: boolean;
}

/** Dossiers à droits propres sur la chaîne d'ascendance d'un dossier (lui compris), du plus proche à la racine. */
function overrideChain(folderId: string | null, byId: Map<string, { parentId: string | null; overridden: boolean }>): string[] {
    const chain: string[] = [];
    let current = folderId;
    for (let depth = 0; current && depth < 50; depth++) {
        const node = byId.get(current);
        if (!node) break;
        if (node.overridden) chain.push(current);
        current = node.parentId;
    }
    return chain;
}

type Db = Pick<typeof prisma, 'folder' | 'storedFile'>;

async function folderOverrideIndex(spaceId: string, db: Db = prisma) {
    const rows = await db.folder.findMany({
        where: { workspaceId: spaceId },
        select: { id: true, parentId: true, _count: { select: { folderPermissions: true } } },
    });
    return new Map(rows.map(r => [r.id, { parentId: r.parentId, overridden: r._count.folderPermissions > 0 }]));
}

const sameChain = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Conflit d'écriture concurrente d'une transaction sérialisable (P2034) : rien n'a été déplacé, l'appelant réessaie. */
const isSerializationFailure = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2034';
const CONCURRENT_MOVE = 'Le contenu a changé pendant le déplacement : réessayez.';

const ACCESS_SCOPE_CHANGE = "Ce déplacement changerait les accès (dossier à droits propres) : à faire depuis l'espace Fichiers.";

const NO_ORGANIZE = 'Unauthorized: permission FILE_ORGANIZE requise pour déplacer les éléments des autres';
const NO_UPLOAD_AT_DESTINATION = 'Unauthorized: permission UPLOAD requise sur le dossier de destination';

/**
 * Permission résolue dans un dossier (droits propres compris), ou celle de l'espace pour la racine.
 * Mémoïsée par dossier : un déplacement groupé ne résout chaque dossier qu'une fois.
 */
function folderPermResolver(userId: string, spaceId: string, spaceLevel: PermissionResult) {
    const cache = new Map<string, Promise<PermissionResult | null>>();
    return (folderId: string | null) => {
        if (!folderId) return Promise.resolve<PermissionResult | null>(spaceLevel);
        let pending = cache.get(folderId);
        if (!pending) cache.set(folderId, pending = getPermission(userId, { spaceId, folderId }));
        return pending;
    };
}

/**
 * Chacun déplace librement ce qu'il a créé ; déplacer l'élément d'un autre exige FILE_ORGANIZE là où il se
 * trouve (audit P7 : avant, aucune permission ; puis FILE_ORGANIZE même pour ses propres éléments, que le
 * rôle MEMBER n'a pas). `scopeOf` donne le dossier où lire FILE_ORGANIZE.
 */
async function canMoveAll<T extends { ownerId: string }>(
    userId: string, items: T[], scopeOf: (item: T) => string | null, permIn: ReturnType<typeof folderPermResolver>,
): Promise<boolean> {
    for (const item of items) {
        if (item.ownerId === userId) continue;
        if (!(await permIn(scopeOf(item)))?.permissions['FILE_ORGANIZE']) return false;
    }
    return true;
}

/** PATCH /spaces/:spaceId/files/move, pour un ou plusieurs fichiers. `folderId` : dossier cible, `null` ou `'root'` pour la racine. */
export async function moveFiles(userId: string, spaceId: string, fileIds: string[], folderId: string | null | undefined, options: MoveOptions = {}) {
    const base = await spacePerm(userId, spaceId);
    if (!base.ok) return base;

    const target = folderTarget(folderId);
    if (target) {
        const targetFolder = await prisma.folder.findFirst({ where: { id: target, workspaceId: spaceId }, select: { id: true } });
        if (!targetFolder) return fail(400, 'Dossier de destination invalide pour cet espace');
    }

    const unique = [...new Set(fileIds)];
    const files = await prisma.storedFile.findMany({ where: { id: { in: unique }, workspaceId: spaceId }, select: { id: true, folderId: true, ownerId: true } });
    if (files.length !== unique.length) return fail(404, 'File not found');

    const permIn = folderPermResolver(userId, spaceId, base.data);
    if (!(await canMoveAll(userId, files, f => f.folderId, permIn))) return fail(403, NO_ORGANIZE);
    // Déposer dans un dossier, c'est y ajouter du contenu : mêmes droits que l'upload, droits propres compris.
    if (folderId !== undefined && !(await permIn(target))?.permissions['UPLOAD']) return fail(403, NO_UPLOAD_AT_DESTINATION);

    if (options.guardAccessScope) {
        // Contrôle et écriture dans une même transaction sérialisable : un changement de droits ou d'arbre entre
        // les deux ne peut pas faire passer un déplacement qui change les accès.
        try {
            const refused = await prisma.$transaction(async tx => {
                const current = await tx.storedFile.findMany({ where: { id: { in: unique }, workspaceId: spaceId }, select: { id: true, folderId: true } });
                if (current.length !== unique.length) return fail(404, 'File not found');
                const index = await folderOverrideIndex(spaceId, tx);
                const destination = overrideChain(target, index);
                if (current.some(f => !sameChain(overrideChain(f.folderId, index), destination))) return fail(409, ACCESS_SCOPE_CHANGE);
                if (folderId !== undefined) await tx.storedFile.updateMany({ where: { id: { in: unique }, workspaceId: spaceId }, data: { folderId: target } });
                return null;
            }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
            if (refused) return refused;
        } catch (e) {
            if (isSerializationFailure(e)) return fail(409, CONCURRENT_MOVE);
            throw e;
        }
    } else if (folderId !== undefined) {
        await prisma.storedFile.updateMany({ where: { id: { in: unique }, workspaceId: spaceId }, data: { folderId: target } });
    }
    const moved = (await prisma.storedFile.findMany({ where: { id: { in: unique }, workspaceId: spaceId } })).map(withNumberSize);
    // Room de l'espace, pas de l'org (audit QI10).
    for (const file of moved) io.to(`space:${spaceId}`).emit('file-moved', { file });
    return ok({ files: moved });
}

/** PATCH /spaces/:spaceId/folders/move, pour un ou plusieurs dossiers. `parentId` : dossier cible, `null` ou `'root'` pour la racine. */
export async function moveFolders(userId: string, spaceId: string, folderIds: string[], parentId: string | null | undefined, options: MoveOptions = {}) {
    const target = folderTarget(parentId);
    if (target && folderIds.includes(target)) return fail(400, 'Cannot move folder into itself');

    const base = await spacePerm(userId, spaceId);
    if (!base.ok) return base;

    if (target) {
        const targetParent = await prisma.folder.findFirst({ where: { id: target, workspaceId: spaceId }, select: { id: true } });
        if (!targetParent) return fail(400, 'Dossier parent invalide pour cet espace');
    }

    const unique = [...new Set(folderIds)];
    const index = await folderOverrideIndex(spaceId);
    const folders = await prisma.folder.findMany({ where: { id: { in: unique }, workspaceId: spaceId }, select: { id: true, parentId: true, ownerId: true } });
    if (folders.length !== unique.length) return fail(404, 'Folder not found in this space');

    const permIn = folderPermResolver(userId, spaceId, base.data);
    // Résolu sur le dossier lui-même, comme le renommage (updateFolder).
    if (!(await canMoveAll(userId, folders, f => f.id, permIn))) return fail(403, NO_ORGANIZE);
    if (parentId !== undefined && !(await permIn(target))?.permissions['UPLOAD']) return fail(403, NO_UPLOAD_AT_DESTINATION);

    // Une boucle (dossier déplacé dans l'un de ses descendants) détacherait l'arbre de la racine.
    if (target) {
        for (let current: string | null = target, depth = 0; current && depth < 50; depth++) {
            if (unique.includes(current)) return fail(400, 'Cannot move folder into itself');
            current = index.get(current)?.parentId ?? null;
        }
    }

    if (options.guardAccessScope) {
        try {
            const refused = await prisma.$transaction(async tx => {
                const fresh = await folderOverrideIndex(spaceId, tx);
                const current = await tx.folder.findMany({ where: { id: { in: unique }, workspaceId: spaceId }, select: { id: true, parentId: true } });
                if (current.length !== unique.length) return fail(404, 'Folder not found in this space');
                // Boucle revérifiée sur l'arbre lu dans la transaction.
                for (let at: string | null = target, depth = 0; at && depth < 50; depth++) {
                    if (unique.includes(at)) return fail(400, 'Cannot move folder into itself');
                    at = fresh.get(at)?.parentId ?? null;
                }
                const destination = overrideChain(target, fresh);
                // La chaîne de départ s'arrête au parent : les droits du dossier déplacé lui-même le suivent.
                if (current.some(f => !sameChain(overrideChain(f.parentId, fresh), destination))) return fail(409, ACCESS_SCOPE_CHANGE);
                if (parentId !== undefined) await tx.folder.updateMany({ where: { id: { in: unique }, workspaceId: spaceId }, data: { parentId: target } });
                return null;
            }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
            if (refused) return refused;
        } catch (e) {
            if (isSerializationFailure(e)) return fail(409, CONCURRENT_MOVE);
            throw e;
        }
    } else if (parentId !== undefined) {
        await prisma.folder.updateMany({ where: { id: { in: unique }, workspaceId: spaceId }, data: { parentId: target } });
    }
    const moved = await prisma.folder.findMany({ where: { id: { in: unique }, workspaceId: spaceId } });
    for (const folder of moved) io.to(`space:${spaceId}`).emit('folder-moved', { folder });
    return ok({ folders: moved });
}

/** PATCH /spaces/:spaceId/folders/:folderId : renommer ou recolorer. */
export async function updateFolder(userId: string, spaceId: string, folderId: string, input: { name?: string; color?: string }) {
    // Résolu sur le dossier : son créateur garde la main, et les surcharges de dossier comptent.
    const perm = await getPermission(userId, { spaceId, folderId });
    // FILE_ORGANIZE et appartenance à l'espace : être membre de l'org suffisait (audit QA12).
    if (!perm || !perm.permissions['FILE_ORGANIZE'] || !(await isSpaceMember(userId, spaceId, perm))) return fail(403, UNAUTHORIZED);

    // Le contrôle ci-dessus ne porte que sur spaceId/orgId, pas sur folderId : sans cette vérification, un
    // membre de son propre espace pourrait modifier le dossier d'un autre par identifiant.
    const existing = await prisma.folder.findFirst({ where: { id: folderId, workspaceId: spaceId } });
    if (!existing) return fail(404, 'Folder not found in this space');

    const folder = await prisma.folder.update({ where: { id: folderId }, data: { name: input.name, color: input.color } });
    emitFolderEvent('folder-updated', folder);
    return ok(folder);
}

/** DELETE /spaces/:spaceId/folders/:folderId : le dossier, ses sous-dossiers et tous les fichiers qu'ils contiennent. */
export async function deleteFolder(userId: string, spaceId: string, folderId: string): Promise<ServiceResult<{ folderId: string }>> {
    // Résolu sur le dossier pour un dossier de transcription d'appel seulement (ses droits propres comptent) ; sinon sur
    // l'espace, comme avant : la résolution par dossier donnerait FILE_DELETE à son créateur.
    const perm = await getPermission(userId, await folderDeleteTarget(prisma, spaceId, folderId));
    // Membre de l'espace, pas seulement de l'org (audit QA12).
    if (!perm || !perm.permissions['FILE_DELETE'] || !(await isSpaceMember(userId, spaceId, perm))) return fail(403, UNAUTHORIZED);

    const allFolders = await prisma.folder.findMany({ where: { workspaceId: spaceId } });
    if (!allFolders.some(f => f.id === folderId)) return fail(404, 'Folder not found in this space');
    const childrenOf = (parentId: string): string[] =>
        allFolders.filter(f => f.parentId === parentId).flatMap(child => [child.id, ...childrenOf(child.id)]);
    const targetFolderIds = [folderId, ...childrenOf(folderId)];

    // Dossier de transcription d'appel dans l'arbre (L19a) : seuls ses participants peuvent l'emporter, même à travers un dossier parent.
    if (!(await mayDeleteTranscriptFolders(prisma, userId, targetFolderIds))) return fail(403, UNAUTHORIZED);

    const filesToDelete = await prisma.storedFile.findMany({
        where: { workspaceId: spaceId, folderId: { in: targetFolderIds } },
    });
    for (const file of filesToDelete) {
        await fileManager.deleteFile(file.id).catch(console.error);
    }

    await prisma.folder.deleteMany({ where: { id: folderId, workspaceId: spaceId } });
    await forgetTranscriptFolders(prisma, targetFolderIds);
    // Room de l'espace, pas de l'org (audit QI10).
    emitFolderDeleted(folderId, spaceId);
    return ok({ folderId });
}
