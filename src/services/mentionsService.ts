import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { canAccessTaskScope, requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { canAccessStoredFile, canAccessFolder } from '@/cdn/fileAccess.js';
import { SpaceAccessGate } from '@/services/activityReport/permissionGate.js';
import { ok, fail, type ServiceResult } from '@/services/ai/serviceResult.js';

/**
 * Mentions (@) : recherche, résolution par lecteur et fiches fichier / dossier. Extrait de `routes/mentions.ts`
 * sans changer son comportement ; les routes ne font plus que valider la requête et traduire le résultat.
 */

const CANDIDATE_TAKE = 30;

export type SearchEntry = { id: string; label: string; subtitle?: string };
export type MentionSearchResult = { user: SearchEntry[]; thread: SearchEntry[]; task: SearchEntry[]; file: SearchEntry[]; folder: SearchEntry[]; role: SearchEntry[] };

// User.name/pseudo, Thread.name, Task.title, StoredFile.originalName sont
// tous field-encrypted (prisma-field-encryption) — impossible de faire un
// ILIKE SQL dessus. Prisma déchiffre en JS à la lecture, donc on fetch un
// ensemble borné puis on filtre ici, comme le fait déjà GET /orgs/users/:orgId
// (pas de `?q=` SQL non plus).
function matches(q: string, ...values: (string | null | undefined)[]): boolean {
    if (!q) return true;
    const needle = q.toLowerCase();
    return values.some(v => v?.toLowerCase().includes(needle));
}

export interface MentionSearchInput {
    q: string; orgId: string; spaceId?: string; types: Set<string>;
    /** Contrôles de droit de conteneur au plus par type (fichiers, dossiers) ; défaut : 60 (comportement de la route). */
    maxChecks?: number;
}

/** Contrôles par lots : la concurrence reste bornée quelle que soit la liste. */
export async function mapBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
    return out;
}
const CHECK_BATCH = 10;

/** Types dont la lecture a atteint son plafond de candidats : des éléments ont pu ne pas être examinés. */
export type MentionSaturation = Set<keyof MentionSearchResult>;

/** GET /mentions/search. 403 hors de l'org (ou de l'espace demandé). */
export async function searchMentions(userId: string, input: MentionSearchInput): Promise<ServiceResult<MentionSearchResult>> {
    const r = await searchMentionsDetailed(userId, input);
    return r.ok ? ok(r.data.result) : r;
}

/** Comme `searchMentions`, avec les types dont le plafond de lecture ou de contrôles a été atteint (outils de l'agent). */
export async function searchMentionsDetailed(userId: string, input: MentionSearchInput): Promise<ServiceResult<{ result: MentionSearchResult; saturated: MentionSaturation }>> {
    const { q, orgId, spaceId } = input;
    const maxChecks = input.maxChecks ?? CANDIDATE_TAKE * 2;
    const saturated: MentionSaturation = new Set();
    const requestedTypes = input.types;

    // Avec un spaceId : membre de l'espace, pas seulement de l'org (audit QA9).
    const perm = spaceId
        ? ((await requireSpaceAccess(userId, spaceId)).ok ? await getPermission(userId, { orgId, spaceId }) : null)
        : await getPermission(userId, { orgId });
    if (!perm) return fail(403, 'Forbidden');

    const result: MentionSearchResult = {
        user: [], thread: [], task: [], file: [], folder: [], role: [],
    };

    if (requestedTypes.has('user')) {
        const users = await prisma.user.findMany({
            where: { orgMembers: { some: { organizationId: orgId } } },
            select: { id: true, name: true, pseudo: true, avatarUrl: true },
            take: CANDIDATE_TAKE * 3,
        });
        result.user = users
            .filter(u => matches(q, u.name, u.pseudo))
            .slice(0, CANDIDATE_TAKE)
            .map(u => ({ id: u.id, label: u.name || u.pseudo || u.id, subtitle: u.pseudo || undefined }));
    }

    if (requestedTypes.has('thread')) {
        const threads = await prisma.thread.findMany({
            where: spaceId ? { workspaceId: spaceId } : { organizationId: orgId },
            select: { id: true, name: true, isPrivate: true, membersId: true, type: true },
            take: CANDIDATE_TAKE * 3,
        });
        if (threads.length >= CANDIDATE_TAKE * 3) saturated.add('thread');
        result.thread = threads
            .filter(t => (!t.isPrivate || t.membersId.includes(userId)) && matches(q, t.name))
            .slice(0, CANDIDATE_TAKE)
            .map(t => ({ id: t.id, label: t.name, subtitle: t.type }));
    }

    if (requestedTypes.has('task')) {
        // Tâches d'espace : seulement ceux dont l'appelant est membre ;
        // hors espace : celles qu'il a créées ou qui lui sont assignées,
        // comme listMyTasks (audit QA9, cf. QA8).
        const tasks = await prisma.task.findMany({
            where: {
                organizationId: orgId, spaceId: spaceId ?? undefined, archived: false,
                OR: [{ spaceId: { not: null } }, { creatorId: userId }, { assignees: { some: { id: userId } } }],
            },
            select: { id: true, title: true, status: true, spaceId: true },
            take: CANDIDATE_TAKE * 3,
        });
        const gate = new SpaceAccessGate(userId, orgId);
        const visibleTasks = await gate.filter(tasks, t => t.spaceId);
        result.task = visibleTasks
            .filter(t => matches(q, t.title))
            .slice(0, CANDIDATE_TAKE)
            .map(t => ({ id: t.id, label: t.title, subtitle: t.status }));
    }

    if (requestedTypes.has('file')) {
        const files = await prisma.storedFile.findMany({
            where: { orgId, workspaceId: spaceId ?? undefined },
            select: { originalName: true, mimeType: true, id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, threadId: true, taskId: true, folderId: true },
            take: CANDIDATE_TAKE * 3,
        });
        if (files.length >= CANDIDATE_TAKE * 3) saturated.add('file');
        const matching = files.filter(f => matches(q, f.originalName));
        if (matching.length > maxChecks) saturated.add('file');
        const candidates = matching.slice(0, maxChecks);
        // getPermission(...) !== null valait pour tout membre de l'org :
        // les pièces jointes de DM entre deux autres membres étaient
        // listées. Contrôle du conteneur réel du fichier (audits QA9 / QI5).
        const accessChecks = await mapBatches(candidates, CHECK_BATCH, f => canAccessStoredFile(userId, f, 'READ'));
        result.file = candidates
            .filter((_, i) => accessChecks[i])
            .slice(0, CANDIDATE_TAKE)
            .map(f => ({ id: f.id, label: f.originalName, subtitle: f.mimeType }));
    }

    if (requestedTypes.has('folder')) {
        const folders = await prisma.folder.findMany({
            where: { orgId, workspaceId: spaceId ?? undefined },
            select: { id: true, name: true, ownerId: true, orgId: true, workspaceId: true },
            take: CANDIDATE_TAKE * 3,
        });
        if (folders.length >= CANDIDATE_TAKE * 3) saturated.add('folder');
        const matching = folders.filter(f => matches(q, f.name));
        if (matching.length > maxChecks) saturated.add('folder');
        const candidates = matching.slice(0, maxChecks);
        const accessChecks = await mapBatches(candidates, CHECK_BATCH, f => canAccessFolder(userId, f, 'READ'));
        result.folder = candidates
            .filter((_, i) => accessChecks[i])
            .slice(0, CANDIDATE_TAKE)
            .map(f => ({ id: f.id, label: f.name, subtitle: 'Dossier' }));
    }

    if (requestedTypes.has('role')) {
        // Role.name n'est pas chiffré (pas de `/// @encrypted` sur ce
        // champ) — contrairement à user/task/file ci-dessus, on peut
        // filtrer directement en SQL via `contains`.
        const roles = await prisma.role.findMany({
            where: { orgId, name: { contains: q, mode: 'insensitive' } },
            select: { id: true, name: true },
            take: CANDIDATE_TAKE,
        });
        result.role = roles.map(r => ({ id: r.id, label: r.name }));
    }

    return ok({ result, saturated });
}

/** Colonnes d'un fichier que FileCard affiche. encryptedFileKey / iv / blobId restent servis par GET /api/cdn/meta/:id (audit QA9). */
const FILE_CARD_SELECT = {
    id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, threadId: true, taskId: true, folderId: true,
    originalName: true, mimeType: true, size: true, createdAt: true,
    _count: { select: { filePermissions: true } },
} as const;

/**
 * GET /mentions/file/:fileId. Contrôle du conteneur réel (DM, salon privé, espace, tâche) : 403 aussi pour un
 * fichier absent, pour ne pas confirmer son existence.
 */
export async function getMentionFile(userId: string, orgId: string, fileId: string) {
    const file = await prisma.storedFile.findUnique({ where: { id: fileId, orgId }, select: FILE_CARD_SELECT });
    if (!file || !(await canAccessStoredFile(userId, file, 'READ'))) return fail(403, 'Forbidden');
    return ok({ ...file, size: Number(file.size) });
}

/** GET /mentions/folder/:folderId : modèle complet du FolderRefCard. */
export async function getMentionFolder(userId: string, orgId: string, folderId: string) {
    const folder = await prisma.folder.findUnique({
        where: { id: folderId, orgId },
        select: {
            id: true, ownerId: true, orgId: true, workspaceId: true,
            name: true, color: true, createdAt: true,
            _count: { select: { folderPermissions: true } },
        },
    });
    if (!folder || !(await canAccessFolder(userId, folder, 'READ'))) return fail(403, 'Forbidden');
    return ok(folder);
}

export type MentionItemType = 'user' | 'thread' | 'task' | 'file' | 'folder' | 'role';
export interface MentionItem { type: MentionItemType; id: string }
export type ResolvedMention =
    | (MentionItem & { ok: false })
    | (MentionItem & { ok: true; label: string; spaceId?: string | null });

/**
 * POST /mentions/resolve. Point d'anti-fuite : deux lecteurs d'un même message peuvent avoir des accès
 * différents à l'entité taguée, donc la résolution se fait par LECTEUR, jamais en faisant confiance à ce que
 * l'émetteur du message a déclaré dans son sidecar `references[]`.
 */
export async function resolveMentions(userId: string, orgId: string, items: MentionItem[]): Promise<ServiceResult<{ items: ResolvedMention[] }>> {
    // Le lecteur doit être membre de l'org qu'il nomme : 'user' et 'role'
    // résolvaient les noms de n'importe quelle organisation (audit QA9).
    if (!(await getPermission(userId, { orgId }))) return fail(403, 'Forbidden');

    const results = await Promise.all(items.map(async (item): Promise<ResolvedMention> => {
        switch (item.type) {
            case 'user': {
                const member = await prisma.orgMember.findUnique({
                    where: { organizationId_userId: { organizationId: orgId, userId: item.id } },
                    select: { user: { select: { name: true, pseudo: true } } },
                });
                if (!member) return { ...item, ok: false as const };
                return { ...item, ok: true as const, label: member.user.name || member.user.pseudo || item.id };
            }
            case 'thread': {
                // Contrôle porté par la ressource, jamais par l'orgId du
                // client : avec son propre orgId, on lisait le nom de
                // n'importe quel salon privé de la plateforme (audit QA9).
                const access = await requireThreadAccess(userId, item.id);
                if (!access.ok) return { ...item, ok: false as const };
                const thread = await prisma.thread.findUnique({
                    where: { id: item.id },
                    select: { name: true, workspaceId: true, organizationId: true, workspace: { select: { orgId: true } } },
                });
                if (!thread || (thread.organizationId ?? thread.workspace?.orgId) !== orgId) return { ...item, ok: false as const };
                return { ...item, ok: true as const, label: thread.name, spaceId: thread.workspaceId };
            }
            case 'task': {
                const task = await prisma.task.findFirst({ where: { id: item.id, organizationId: orgId }, select: { title: true, spaceId: true } });
                if (!task || !(await canAccessTaskScope(userId, orgId, task.spaceId))) return { ...item, ok: false as const };
                return { ...item, ok: true as const, label: task.title, spaceId: task.spaceId };
            }
            case 'file': {
                const file = await prisma.storedFile.findFirst({
                    where: { id: item.id, orgId },
                    select: { originalName: true, id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, threadId: true, taskId: true, folderId: true },
                });
                if (!file || !(await canAccessStoredFile(userId, file, 'READ'))) return { ...item, ok: false as const };
                return { ...item, ok: true as const, label: file.originalName, spaceId: file.workspaceId };
            }
            case 'folder': {
                const folder = await prisma.folder.findFirst({
                    where: { id: item.id, orgId },
                    select: { id: true, name: true, ownerId: true, orgId: true, workspaceId: true },
                });
                if (!folder || !(await canAccessFolder(userId, folder, 'READ'))) return { ...item, ok: false as const };
                return { ...item, ok: true as const, label: folder.name, spaceId: folder.workspaceId };
            }
            case 'role': {
                // Un rôle est un objet d'org, pas d'espace : simple
                // vérification d'appartenance à l'org, comme 'user'.
                const perm = await getPermission(userId, { orgId });
                if (!perm) return { ...item, ok: false as const };
                const role = await prisma.role.findUnique({ where: { id: item.id }, select: { name: true, orgId: true } });
                if (!role || role.orgId !== orgId) return { ...item, ok: false as const };
                return { ...item, ok: true as const, label: role.name };
            }
            default:
                return { ...item, ok: false as const };
        }
    }));

    return ok({ items: results });
}
