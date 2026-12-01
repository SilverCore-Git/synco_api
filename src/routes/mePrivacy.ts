import { Router, type Request, type RequestHandler, type Response } from 'express';
import { ExportRefused, generateExport, getExport, listOwnExports, startExport } from '../privacy/exportService.js';
import {
    RequestRefused,
    accessLogFor,
    confirmIdentity,
    createRequestByPerson,
    listOwnRequests,
} from '../privacy/privacyRequests.js';
import { buildInventory } from '../privacy/subjectData.js';
import { defaultPrivacyRouteDeps, type PrivacyRouteDeps } from '../privacy/privacyWiring.js';
import { respondError } from './adminPrivacy.js';

/**
 * `/api/me/privacy` (R4, C2 §6) : « Mes données ». Monté derrière authMiddleware et banMiddleware.
 *
 * Tout est filtré sur l'identité du jeton (`req.user.sub`) : on ne lit jamais l'identifiant d'une
 * personne dans l'URL ou le corps, donc une personne ne voit jamais la demande, l'export ou
 * l'historique d'une autre. Une ressource d'autrui répond « introuvable », comme une ressource absente.
 * Aucune route ne rend d'identité de l'équipe (ni `handledById`, ni auteur d'un accès).
 */
export function createMePrivacyRouter(deps: PrivacyRouteDeps): Router {
    const router = Router();

    const wrap = (handler: (req: Request, res: Response, userId: string) => Promise<void>): RequestHandler => (req, res) => {
        const userId = req.user?.sub;
        if (!userId) {
            res.status(401).json({ error: 'unauthorized' });
            return;
        }
        res.set('Cache-Control', 'no-store');
        handler(req, res, userId).catch((error: unknown) => respondError(res, error));
    };

    /** Ce qu'on détient sur moi : par type, nombre, finalité, durée, prochaine suppression. */
    router.get('/', wrap(async (_req, res, userId) => {
        res.json({ types: await buildInventory(await deps.db(), userId, { withNextDeletion: true }) });
    }));

    router.get('/requests', wrap(async (_req, res, userId) => {
        res.json({ requests: await listOwnRequests(await deps.db(), userId) });
    }));

    router.post('/requests', wrap(async (req, res, userId) => {
        const type = typeof req.body === 'object' && req.body !== null ? (req.body as { type?: unknown }).type : undefined;
        res.status(201).json(await createRequestByPerson(await deps.requests(), userId, type));
    }));

    router.post('/requests/:id/confirm', wrap(async (req, res, userId) => {
        const id = typeof req.params.id === 'string' ? req.params.id : '';
        res.json(await confirmIdentity(await deps.requests(), userId, id));
    }));

    router.post('/export', wrap(async (_req, res, userId) => {
        const exportDeps = await deps.exports();
        const { id } = await startExport(exportDeps, userId, null);
        deps.schedule(() => generateExport(exportDeps, id));
        res.status(202).json({ id, status: 'PENDING' });
    }));

    router.get('/export', wrap(async (_req, res, userId) => {
        res.json({ exports: await listOwnExports(await deps.db(), userId, deps.now()) });
    }));

    /** Sans `?download=1` : l'état seulement ; avec : l'archive (et l'export sera effacé 24 h après). */
    router.get('/export/:id', wrap(async (req, res, userId) => {
        const id = typeof req.params.id === 'string' ? req.params.id : '';
        const { view, archive } = await getExport(await deps.db(), userId, id, { download: req.query.download === '1' }, deps.now());
        if (archive !== null) {
            res.set('Content-Disposition', 'attachment; filename="synco-export.json"');
            res.type('application/json').send(archive);
            return;
        }
        res.json(view);
    }));

    /** Qui a ouvert ma fiche, quand et pour quel motif (jamais qui à l'intérieur de l'équipe). */
    router.get('/access-log', wrap(async (_req, res, userId) => {
        res.json({ entries: await accessLogFor(await deps.db(), userId) });
    }));

    return router;
}

export { ExportRefused, RequestRefused };
export default createMePrivacyRouter(defaultPrivacyRouteDeps());
