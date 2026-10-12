import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { canAccessTaskScope, requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { canAccessStoredFile, canAccessFolder } from '@/cdn/fileAccess.js';
import { SpaceAccessGate } from '@/services/activityReport/permissionGate.js';
import { z } from 'zod';

const router = Router();

const CANDIDATE_TAKE = 30;

type SearchEntry = { id: string; label: string; subtitle?: string };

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

const searchQuerySchema = z.object({
    q: z.string().max(200).optional().default(''),
    types: z.string().optional().default('user,thread,task,file,folder,role'),
    orgId: z.string(),
    spaceId: z.string().optional(),
});

router.get('/search', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsed = searchQuerySchema.safeParse(req.query);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid query' });
            return;
        }
        const { q, orgId, spaceId } = parsed.data;
        const requestedTypes = new Set(parsed.data.types.split(',').map(t => t.trim()));

        // Avec un spaceId : membre de l'espace, pas seulement de l'org (audit QA9).
        const perm = spaceId
            ? ((await requireSpaceAccess(userId, spaceId)).ok ? await getPermission(userId, { orgId, spaceId }) : null)
            : await getPermission(userId, { orgId });
        if (!perm) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }

        const result: { user: SearchEntry[]; thread: SearchEntry[]; task: SearchEntry[]; file: SearchEntry[]; folder: SearchEntry[]; role: SearchEntry[] } = {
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
                select: { originalName: true, mimeType: true, id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, taskId: true, folderId: true },
                take: CANDIDATE_TAKE * 3,
            });
            const candidates = files.filter(f => matches(q, f.originalName)).slice(0, CANDIDATE_TAKE * 2);
            // getPermission(...) !== null valait pour tout membre de l'org :
            // les pièces jointes de DM entre deux autres membres étaient
            // listées. Contrôle du conteneur réel du fichier (audits QA9 / QI5).
            const accessChecks = await Promise.all(candidates.map(f => canAccessStoredFile(userId, f, 'READ')));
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
            const candidates = folders.filter(f => matches(q, f.name)).slice(0, CANDIDATE_TAKE * 2);
            const accessChecks = await Promise.all(candidates.map(f => canAccessFolder(userId, f, 'READ')));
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

        res.json(result);
    } catch (error) {
        console.error('[mentions/search]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

const fileParamsSchema = z.object({ fileId: z.string().min(1) });
const fileQuerySchema = z.object({ orgId: z.string() });

// Contrepartie de GET /api/tasks/:orgId/tasks/:taskId (déjà utilisé pour
// afficher une TaskCard réelle) mais pour StoredFile — nécessaire pour que le
// chat puisse embarquer le vrai FileCard.vue (pas une carte HTML statique) :
// il lui faut le modèle complet, pas juste {label, spaceId} de /resolve.
// Même contrôle par-fichier que /resolve (voir commentaire ci-dessus) : un
// lecteur peut avoir un accès restreint à ce fichier précis même s'il est
// membre de l'espace.
router.get('/file/:fileId', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsedParams = fileParamsSchema.safeParse(req.params);
        const parsedQuery = fileQuerySchema.safeParse(req.query);
        if (!parsedParams.success || !parsedQuery.success) {
            res.status(400).json({ error: 'Invalid request' });
            return;
        }
        const { fileId } = parsedParams.data;
        const { orgId } = parsedQuery.data;

        // Projection : ce que FileCard affiche. encryptedFileKey / iv / blobId
        // restent servis par GET /api/cdn/meta/:id (audit QA9).
        const file = await prisma.storedFile.findUnique({
            where: { id: fileId, orgId },
            select: {
                id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, taskId: true, folderId: true,
                originalName: true, mimeType: true, size: true, createdAt: true,
                _count: { select: { filePermissions: true } },
            },
        });
        // Contrôle du conteneur réel (DM, salon privé, espace, tâche) : 403
        // aussi pour un fichier absent, pour ne pas confirmer son existence.
        if (!file || !(await canAccessStoredFile(userId, file, 'READ'))) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }

        res.json({ ...file, size: Number(file.size) });
    } catch (error) {
        console.error('[mentions/file]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

const folderParamsSchema = z.object({ folderId: z.string().min(1) });

// Contrepartie de GET /api/mentions/file/:fileId pour un dossier — modèle
// complet nécessaire au FolderRefCard affiché dans le chat (voir
// MarkdownRender.vue), pas juste {label, spaceId} de /resolve.
router.get('/folder/:folderId', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsedParams = folderParamsSchema.safeParse(req.params);
        const parsedQuery = fileQuerySchema.safeParse(req.query);
        if (!parsedParams.success || !parsedQuery.success) {
            res.status(400).json({ error: 'Invalid request' });
            return;
        }
        const { folderId } = parsedParams.data;
        const { orgId } = parsedQuery.data;

        const folder = await prisma.folder.findUnique({
            where: { id: folderId, orgId },
            select: {
                id: true, ownerId: true, orgId: true, workspaceId: true,
                name: true, color: true, createdAt: true,
                _count: { select: { folderPermissions: true } },
            },
        });
        if (!folder || !(await canAccessFolder(userId, folder, 'READ'))) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }

        res.json(folder);
    } catch (error) {
        console.error('[mentions/folder]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

const resolveBodySchema = z.object({
    orgId: z.string(),
    items: z.array(z.object({
        type: z.enum(['user', 'thread', 'task', 'file', 'folder', 'role']),
        id: z.string().min(1),
    })).max(100),
});

// Point d'anti-fuite : deux lecteurs d'un même message peuvent avoir des
// accès différents à l'entité taguée, donc la résolution se fait par
// LECTEUR (req.user), jamais en faisant confiance à ce que l'émetteur du
// message a déclaré dans son sidecar `references[]`.
router.post('/resolve', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsed = resolveBodySchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid body' });
            return;
        }
        const { orgId, items } = parsed.data;

        // Le lecteur doit être membre de l'org qu'il nomme : 'user' et 'role'
        // résolvaient les noms de n'importe quelle organisation (audit QA9).
        if (!(await getPermission(userId, { orgId }))) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }

        const results = await Promise.all(items.map(async (item) => {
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
                        select: { originalName: true, id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, taskId: true, folderId: true },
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

        res.json({ items: results });
    } catch (error) {
        console.error('[mentions/resolve]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

export default router;
