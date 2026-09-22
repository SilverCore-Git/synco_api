import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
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
    types: z.string().optional().default('user,thread,task,file,role'),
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

        const perm = await getPermission(userId, { orgId, spaceId });
        if (!perm) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }

        const result: { user: SearchEntry[]; thread: SearchEntry[]; task: SearchEntry[]; file: SearchEntry[]; role: SearchEntry[] } = {
            user: [], thread: [], task: [], file: [], role: [],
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
            const tasks = await prisma.task.findMany({
                where: { organizationId: orgId, spaceId: spaceId ?? undefined, archived: false },
                select: { id: true, title: true, status: true },
                take: CANDIDATE_TAKE * 3,
            });
            result.task = tasks
                .filter(t => matches(q, t.title))
                .slice(0, CANDIDATE_TAKE)
                .map(t => ({ id: t.id, label: t.title, subtitle: t.status }));
        }

        if (requestedTypes.has('file')) {
            const files = await prisma.storedFile.findMany({
                where: { orgId, workspaceId: spaceId ?? undefined },
                select: { id: true, originalName: true, mimeType: true },
                take: CANDIDATE_TAKE * 3,
            });
            const candidates = files.filter(f => matches(q, f.originalName)).slice(0, CANDIDATE_TAKE * 2);
            const accessChecks = await Promise.all(candidates.map(f => getPermission(userId, { fileId: f.id })));
            result.file = candidates
                .filter((_, i) => accessChecks[i] !== null)
                .slice(0, CANDIDATE_TAKE)
                .map(f => ({ id: f.id, label: f.originalName, subtitle: f.mimeType }));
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

        const perm = await getPermission(userId, { fileId, orgId });
        if (!perm) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }

        const file = await prisma.storedFile.findUnique({
            where: { id: fileId, orgId },
            include: { _count: { select: { filePermissions: true } } },
        });
        if (!file) {
            res.status(404).json({ error: 'Not found' });
            return;
        }

        res.json({ ...file, size: Number(file.size) });
    } catch (error) {
        console.error('[mentions/file]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

const resolveBodySchema = z.object({
    orgId: z.string(),
    items: z.array(z.object({
        type: z.enum(['user', 'thread', 'task', 'file', 'role']),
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
                    const perm = await getPermission(userId, { threadId: item.id, orgId });
                    if (!perm) return { ...item, ok: false as const };
                    const thread = await prisma.thread.findUnique({ where: { id: item.id }, select: { name: true, workspaceId: true } });
                    if (!thread) return { ...item, ok: false as const };
                    return { ...item, ok: true as const, label: thread.name, spaceId: thread.workspaceId };
                }
                case 'task': {
                    const perm = await getPermission(userId, { taskId: item.id, orgId });
                    if (!perm) return { ...item, ok: false as const };
                    const task = await prisma.task.findUnique({ where: { id: item.id }, select: { title: true, spaceId: true } });
                    if (!task) return { ...item, ok: false as const };
                    return { ...item, ok: true as const, label: task.title, spaceId: task.spaceId };
                }
                case 'file': {
                    const perm = await getPermission(userId, { fileId: item.id, orgId });
                    if (!perm) return { ...item, ok: false as const };
                    const file = await prisma.storedFile.findUnique({ where: { id: item.id }, select: { originalName: true, workspaceId: true } });
                    if (!file) return { ...item, ok: false as const };
                    return { ...item, ok: true as const, label: file.originalName, spaceId: file.workspaceId };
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
