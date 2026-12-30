import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { VERSIONS, e2eeOverview, e2eeUserDetail, listE2eeUsers, remindMigration, setMigrationForced } from '@/services/e2eeAdminService.js';
import type { E2eeVersion } from '@/utils/e2eeVersion.js';

/**
 * Suivi de la migration E2EE v5 (D12), monté sous /api/admin/e2ee derrière adminMiddleware : administrateurs Synco
 * seulement, jamais les administrateurs d'une organisation. Aucune clé n'est rendue.
 */
const router = Router();

const MESSAGES = {
    not_found: 'Utilisateur introuvable.',
    migration_closed: "La migration n'est pas ouverte sur ce serveur.",
    nothing_to_migrate: "Ce compte n'a rien à migrer.",
    reminded_recently: 'Un rappel a déjà été envoyé il y a moins de 24 heures.',
} as const;

const listQuery = z.object({
    q: z.string().max(64).optional(),
    version: z.enum(VERSIONS as [E2eeVersion, ...E2eeVersion[]]).optional(),
    cursor: z.string().min(1).max(64).optional(),
});

const handle = (label: string, fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response): Promise<void> => {
    try {
        await fn(req, res);
    } catch (error) {
        console.error(`[ADMIN E2EE] ${label} :`, (error as Error)?.message);
        res.status(500).json({ error: 'Erreur interne du serveur' });
    }
};

router.get('/overview', handle('totaux', async (_req, res) => { res.json(await e2eeOverview()); }));

router.get('/users', handle('liste', async (req, res) => {
    const query = listQuery.safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: 'Paramètres invalides' }); return; }
    res.json(await listE2eeUsers(query.data));
}));

router.get('/users/:id', handle('détail', async (req, res) => {
    const detail = await e2eeUserDetail(String(req.params.id));
    if (!detail) { res.status(404).json({ error: MESSAGES.not_found, reason: 'not_found' }); return; }
    res.json(detail);
}));

type Action = (id: string) => ReturnType<typeof remindMigration>;
const act = (label: string, action: Action) => handle(label, async (req, res) => {
    const id = String(req.params.id);
    const result = await action(id);
    if (!result.ok) { res.status(result.status).json({ error: MESSAGES[result.reason], reason: result.reason }); return; }
    res.json(await e2eeUserDetail(id));
});

router.post('/users/:id/remind', act('rappel', (id) => remindMigration(id)));
router.post('/users/:id/force', act('forcer', (id) => setMigrationForced(id, true)));
router.delete('/users/:id/force', act('annuler', (id) => setMigrationForced(id, false)));

export default router;
