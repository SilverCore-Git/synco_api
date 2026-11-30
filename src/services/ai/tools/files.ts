import { z } from 'zod';
import { ensureSpaceInOrg } from '../../spacesService.js';
import {
    ensureFilesEnabled, listSpaceFiles, listFolders, listFileReferences, listOrgFiles,
    moveFiles, moveFolders, updateFolder, deleteFile, deleteFolder,
} from '../../filesService.js';
import { ok, type ServiceResult } from '../serviceResult.js';
import type { ToolSpec } from '../toolSpec.js';

const id = z.string().min(1).max(64);
const pageSchema = {
    cursor: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
};

/** Plafonds de lecture : une org compte des milliers de fichiers, le résultat reste borné (09 §4). */
const DEFAULT_PAGE = 50;
const MAX_FOLDERS = 200;
const MAX_REFERENCES = 50;

/** Même nom de dossier que la route (`updateFolderSchema`) : pas de caractère réservé d'un système de fichiers. */
const FOLDER_NAME = z.string().min(1).max(255).regex(/^[^<>:"/\\|?*]+$/, 'Nom de dossier invalide');

/**
 * Garde d'org (les identifiants viennent du modèle, audit QI8) et module Fichiers actif, puis l'appel au service.
 * Le droit sur l'espace, lui, est contrôlé par le service comme par la route.
 */
async function inSpace<T>(orgId: string, spaceId: string, run: () => Promise<ServiceResult<T>>): Promise<ServiceResult<T>> {
    const inOrg = await ensureSpaceInOrg(orgId, spaceId);
    if (!inOrg.ok) return inOrg;
    const enabled = await ensureFilesEnabled(orgId);
    return enabled.ok ? run() : enabled;
}

interface FileRow {
    id: string; originalName: string; mimeType: string; size: number; folderId: string | null;
    ownerId: string; createdAt: Date; _count?: { filePermissions: number };
}

/** Métadonnées seulement : ni clé, ni vecteur d'initialisation, ni empreinte, ni identifiant de blob (PC103). */
const fileSummary = (f: FileRow) => ({
    id: f.id, name: f.originalName, mimeType: f.mimeType, size: f.size, folderId: f.folderId,
    ownerId: f.ownerId, createdAt: f.createdAt.toISOString(),
    ...(f._count ? { restricted: f._count.filePermissions > 0 } : {}),
});

/** Page d'une liste ordonnée : le curseur est l'identifiant du dernier élément rendu. */
function pageOf<T extends { id: string }>(items: T[], cursor: string | undefined, limit: number) {
    const start = cursor ? items.findIndex(i => i.id === cursor) + 1 : 0;
    const page = items.slice(start, start + limit);
    const more = start + limit < items.length;
    return { page, total: items.length, ...(more && page.length ? { nextCursor: page[page.length - 1]!.id } : {}), truncated: more };
}

const READ_TOOLS: ToolSpec[] = [
    {
        name: 'list_files',
        thirdPartyText: true,
        untrusted: 'file',
        domain: 'files',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['fichiers', 'lister', 'documents', 'dossier', 'files'],
        core: false,
        runtime: 'yes',
        description: "Lister les fichiers d'un espace, ou d'un seul dossier (folderId). Résultat paginé : rappelle avec nextCursor tant que truncated vaut true. "
            + "Seuls les fichiers que l'utilisateur peut voir sont listés. Pour lire le contenu d'un fichier texte, utilise read_file.",
        parameters: z.object({ spaceId: id, folderId: id.optional(), ...pageSchema }),
        category: 'server',
        mutating: false,
        execute: ({ orgId, userId, args }) => inSpace(orgId, args.spaceId, async () => {
            const result = await listSpaceFiles(userId, args.spaceId, args.folderId ? { folderId: args.folderId } : {});
            if (!result.ok) return result;
            const { page, total, nextCursor, truncated } = pageOf(result.data.files, args.cursor, args.limit ?? DEFAULT_PAGE);
            return ok({ files: page.map(fileSummary), total, nextCursor, truncated });
        }),
    },
    {
        name: 'list_folders',
        thirdPartyText: true,
        untrusted: 'file',
        domain: 'files',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['dossiers', 'lister', 'répertoires', 'arborescence', 'folders'],
        core: false,
        runtime: 'yes',
        description: "Lister les dossiers d'un espace : ceux de la racine, ou les sous-dossiers de parentId.",
        parameters: z.object({ spaceId: id, parentId: id.optional() }),
        category: 'server',
        mutating: false,
        execute: ({ orgId, userId, args }) => inSpace(orgId, args.spaceId, async () => {
            const result = await listFolders(userId, args.spaceId, { parentId: args.parentId, take: MAX_FOLDERS + 1 });
            if (!result.ok) return result;
            const folders = result.data.slice(0, MAX_FOLDERS).map(f => ({
                id: f.id, name: f.name, parentId: f.parentId, ownerId: f.ownerId, createdAt: f.createdAt.toISOString(),
            }));
            return ok({ folders, truncated: result.data.length > MAX_FOLDERS });
        }),
    },
    {
        name: 'list_file_references',
        thirdPartyText: true,
        untrusted: 'file',
        domain: 'files',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['fichier', 'cité', 'messages', 'références', 'utilisé'],
        core: false,
        runtime: 'yes',
        description: "Voir dans quels messages de salon un fichier est cité (identifiants, salon, date : jamais le contenu, chiffré). "
            + "Le nombre de messages privés qui le citent est donné sans détail.",
        parameters: z.object({ spaceId: id, fileId: id }),
        category: 'server',
        mutating: false,
        execute: ({ orgId, userId, args }) => inSpace(orgId, args.spaceId, async () => {
            const result = await listFileReferences(userId, args.spaceId, args.fileId, { take: MAX_REFERENCES + 1 });
            if (!result.ok) return result;
            const { threadMessages, dmMessages } = result.data;
            return ok({
                file: { id: result.data.file.id, name: result.data.file.originalName },
                messages: threadMessages.slice(0, MAX_REFERENCES).map(m => ({
                    id: m.id, threadId: m.thread.id, threadName: m.thread.name, senderId: m.senderId, createdAt: m.createdAt.toISOString(),
                })),
                directMessageCount: Math.min(dmMessages.length, MAX_REFERENCES),
                truncated: threadMessages.length > MAX_REFERENCES || dmMessages.length > MAX_REFERENCES,
            });
        }),
    },
    {
        name: 'list_org_files',
        thirdPartyText: true,
        untrusted: 'file',
        domain: 'files',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['stockage', 'fichiers', 'organisation', 'taille', 'quota', 'espace disque'],
        core: false,
        runtime: 'yes',
        description: "Lister les fichiers de toute l'organisation (stockage ; réservé à qui a la permission de stockage de l'org), "
            + "triés par date ou par taille. Le nom des pièces jointes de messages privés n'est pas donné. Résultat paginé.",
        parameters: z.object({ ...pageSchema, sort: z.enum(['size', 'date']).optional() }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) => {
            const enabled = await ensureFilesEnabled(orgId);
            if (!enabled.ok) return enabled;
            const result = await listOrgFiles(userId, orgId, { sort: args.sort, cursor: args.cursor, take: args.limit ?? DEFAULT_PAGE });
            if (!result.ok) return result;
            const files = result.data.files.map(f => ({
                id: f.id, name: f.dmMessageId ? null : f.originalName, mimeType: f.mimeType, size: f.size,
                kind: f.dmMessageId ? 'direct_message' : f.messageId ? 'thread_message' : f.taskId ? 'task' : f.workspaceId ? 'space' : 'other',
                spaceId: f.workspaceId, ownerId: f.ownerId, createdAt: f.createdAt.toISOString(),
            }));
            const last = files[files.length - 1];
            return ok({ files, truncated: result.data.hasMore, ...(result.data.hasMore && last ? { nextCursor: last.id } : {}) });
        },
    },
    {
        // Catégorie 'client' : le contenu est chiffré de bout en bout, le serveur ne le lit jamais. L'appareil
        // télécharge, déchiffre et rend le texte avec la `version` à rappeler dans update_text_file. Le worker du
        // runtime le lit par le relais CDN du superviseur (`POST /e2ee/files/:fileId/download`, L15-cdn) : fichier
        // d'espace de l'org, 256 Kio au plus, clé d'espace déléguée ; jamais une pièce jointe de MP ni de support.
        name: 'read_file',
        thirdPartyText: true,
        untrusted: 'file',
        domain: 'files',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['lire', 'contenu', 'fichier', 'texte', 'ouvrir', 'read'],
        core: false,
        runtime: 'yes',
        description: "Lire le contenu d'un fichier texte d'un espace (déchiffré chez l'utilisateur, jamais par le serveur). Le résultat contient `version` : "
            + "garde-la pour update_text_file. maxBytes borne la lecture (256 Kio au plus) ; `truncated` signale un fichier plus long. "
            + "Utilise list_files pour connaître les identifiants.",
        parameters: z.object({ fileId: id, maxBytes: z.number().int().min(1).max(262144).optional() }),
        category: 'client',
        mutating: false,
    },
];

const WRITE_TOOLS: ToolSpec[] = [
    {
        // Mêmes droits que `replaceFileContent` (WRITE) et même chiffrement que l'éditeur : exécuté par l'appareil
        // (kind `file.update_text`, 12 §4.2). Refus si le fichier a changé depuis la lecture (`baseVersion`).
        name: 'update_text_file',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['modifier', 'éditer', 'remplacer', 'contenu', 'fichier', 'texte', 'update'],
        core: false,
        runtime: 'device_only',
        description: "Remplacer ENTIÈREMENT le contenu d'un fichier texte existant. Lis d'abord le fichier avec read_file et passe sa `version` "
            + "dans baseVersion : si le fichier a changé depuis, l'action échoue (file_changed) et rien n'est écrit. "
            + "Pour un nouveau fichier, utilise create_file.",
        parameters: z.object({
            fileId: id,
            content: z.string().max(262144),
            baseVersion: z.string().min(1).max(100),
        }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'rename_folder',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['dossier', 'renommer', 'nom', 'rename'],
        core: false,
        runtime: 'yes',
        description: "Renommer un dossier d'un espace.",
        parameters: z.object({ spaceId: id, folderId: id, name: FOLDER_NAME }),
        category: 'server',
        mutating: true,
        execute: ({ orgId, userId, args }) => inSpace(orgId, args.spaceId, async () => {
            const result = await updateFolder(userId, args.spaceId, args.folderId, { name: args.name });
            return result.ok ? ok({ id: result.data.id, name: result.data.name }) : result;
        }),
    },
    {
        name: 'move_files',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['fichiers', 'déplacer', 'ranger', 'dossier', 'move'],
        core: false,
        runtime: 'yes',
        description: "Déplacer des fichiers d'un espace dans un dossier (toFolderId) ou à la racine (toFolderId null). "
            + "Refusé si le déplacement changerait qui peut accéder aux fichiers (dossier à droits propres) : l'utilisateur le fait alors depuis l'espace Fichiers.",
        parameters: z.object({ spaceId: id, fileIds: z.array(id).min(1).max(100), toFolderId: id.nullable() }),
        category: 'server',
        mutating: true,
        execute: ({ orgId, userId, args }) => inSpace(orgId, args.spaceId, async () => {
            const result = await moveFiles(userId, args.spaceId, args.fileIds, args.toFolderId, { guardAccessScope: true });
            return result.ok ? ok({ moved: result.data.files.length, toFolderId: args.toFolderId }) : result;
        }),
    },
    {
        name: 'move_folders',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['dossiers', 'déplacer', 'ranger', 'arborescence', 'move'],
        core: false,
        runtime: 'yes',
        description: "Déplacer des dossiers d'un espace dans un autre dossier (toFolderId) ou à la racine (toFolderId null), avec leur contenu. "
            + "Refusé si le déplacement changerait qui peut accéder au contenu (dossier à droits propres) : l'utilisateur le fait alors depuis l'espace Fichiers.",
        parameters: z.object({ spaceId: id, folderIds: z.array(id).min(1).max(100), toFolderId: id.nullable() }),
        category: 'server',
        mutating: true,
        execute: ({ orgId, userId, args }) => inSpace(orgId, args.spaceId, async () => {
            const result = await moveFolders(userId, args.spaceId, args.folderIds, args.toFolderId, { guardAccessScope: true });
            return result.ok ? ok({ moved: result.data.folders.length, toFolderId: args.toFolderId }) : result;
        }),
    },
    {
        name: 'delete_file',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['fichier', 'supprimer', 'effacer', 'delete'],
        core: false,
        runtime: 'yes',
        description: "Supprimer définitivement un fichier d'un espace (irréversible).",
        parameters: z.object({ spaceId: id, fileId: id }),
        category: 'server',
        mutating: true,
        execute: ({ orgId, userId, args }) => inSpace(orgId, args.spaceId, () => deleteFile(userId, args.spaceId, args.fileId)),
    },
    {
        name: 'delete_folder',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['dossier', 'supprimer', 'effacer', 'delete'],
        core: false,
        runtime: 'yes',
        description: "Supprimer définitivement un dossier, ses sous-dossiers et TOUS les fichiers qu'ils contiennent (irréversible).",
        parameters: z.object({ spaceId: id, folderId: id }),
        category: 'server',
        mutating: true,
        execute: ({ orgId, userId, args }) => inSpace(orgId, args.spaceId, () => deleteFolder(userId, args.spaceId, args.folderId)),
    },
];

export const filesTools: ToolSpec[] = [
    {
        // Catégorie 'client' obligatoire : le contenu est chiffré de bout en bout
        // côté navigateur avant l'upload, le serveur ne peut pas le produire.
        // La liste des extensions fait référence à synco_app/src/assets/utils/
        // textFileFormats.ts, qui valide pour de vrai à l'exécution.
        name: 'create_file',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['fichier', 'créer', 'texte', 'document'],
        core: false,
        runtime: 'device_only',
        description: "Créer un fichier texte UTF-8 dans l'espace Fichiers d'un espace de travail. "
            + "Extensions autorisées : txt, md, log, csv, json, xml, yml, ini, sql, html, css, scss, js, ts, vue, py, sh, java, c, cpp, cs, php, go, rs, rb. "
            + "Utilise list_spaces pour connaître les spaceId. Le résultat contient l'identifiant du fichier créé : "
            + "insère-le dans ta réponse sous la forme <file:IDENTIFIANT> pour que l'utilisateur voie une carte cliquable vers ce fichier.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().min(1).max(255),
            content: z.string().optional(),
            folderId: z.string().optional(),
        }),
        category: 'client',
        mutating: true,
    },
    {
        // 'client' aussi : même route et mêmes permissions que la création
        // manuelle depuis le gestionnaire de fichiers, donc aucune logique
        // d'autorisation à redupliquer côté serveur.
        name: 'create_folder',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['dossier', 'créer', 'répertoire'],
        core: false,
        runtime: 'device_only',
        description: "Créer un dossier dans l'espace Fichiers d'un espace de travail. "
            + "Utilise list_spaces pour connaître les spaceId. parentFolderId permet de créer un sous-dossier.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().min(1).max(255),
            parentFolderId: z.string().optional(),
        }),
        category: 'client',
        mutating: true,
    },
    ...READ_TOOLS,
    ...WRITE_TOOLS,
];
