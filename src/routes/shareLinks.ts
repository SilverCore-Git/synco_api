import { Router, type Request, type Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { ServiceResult } from '../services/ai/serviceResult.js';
import { checkFilesEnabled } from '../middleware/filesModule.js';
import {
    canShareTarget, createLink, downloadForRecipient, getLink, listCandidates, listLinks, listReceived, lookupRecipient, openForRecipient,
    publicDownload, publicInfo, publicOpen, revokeLink, updateLink,
} from '../services/shareLinks/shareLinkService.js';
import {
    candidatesQuerySchema, createLinkSchema, linkAuthSchema, linkIdSchema, listLinksQuerySchema, lookupRecipientSchema, updateLinkSchema,
} from '../services/shareLinks/schemas.js';

/**
 * Liens de téléchargement (vibe/features/DOWNLOAD_LINKS_FEATURE.md §6).
 *
 *   /api/orgs/:orgId/links   création et gestion (membres)
 *   /api/links               liens reçus par un compte Synco
 *   /api/public/links        share.synco.one, sans compte
 */

function send<T>(res: Response, result: ServiceResult<T>): void {
    if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
    }
    res.json(result.data);
}

/** Exécute un service ; toute exception est un 500 sans détail. */
const handle = (label: string, run: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
        try {
            await run(req, res);
        } catch (error) {
            console.error(`[shareLinks] ${label} :`, error);
            if (!res.headersSent) res.status(500).json({ error: 'Server error' });
        }
    };

const invalid = (res: Response) => res.status(400).json({ error: 'Requête invalide.' });

// ---------------------------------------------------------------------------
// Gestion : /api/orgs/:orgId/links
// ---------------------------------------------------------------------------

export const orgLinksRouter = Router({ mergeParams: true });
orgLinksRouter.use(checkFilesEnabled);

// Contre l'énumération des comptes Synco par e-mail.
const lookupLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 20,
    keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
    message: { error: 'Trop de recherches, réessayez dans quelques minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
});

orgLinksRouter.post('/recipients/lookup', lookupLimiter, handle('lookup', async (req, res) => {
    const parsed = lookupRecipientSchema.safeParse(req.body);
    if (!parsed.success) return void invalid(res);
    send(res, await lookupRecipient(req.user!.sub, String(req.params.orgId), parsed.data.email));
}));

orgLinksRouter.get('/can-share', handle('can-share', async (req, res) => {
    const parsed = candidatesQuerySchema.safeParse(req.query);
    if (!parsed.success) return void invalid(res);
    send(res, await canShareTarget(req.user!.sub, String(req.params.orgId), parsed.data));
}));

orgLinksRouter.get('/candidates', handle('candidates', async (req, res) => {
    const parsed = candidatesQuerySchema.safeParse(req.query);
    if (!parsed.success) return void invalid(res);
    send(res, await listCandidates(req.user!.sub, String(req.params.orgId), parsed.data));
}));

orgLinksRouter.post('/', handle('create', async (req, res) => {
    const parsed = createLinkSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Requête invalide.' });
        return;
    }
    const result = await createLink(req.user!.sub, String(req.params.orgId), parsed.data);
    if (result.ok) res.status(201);
    send(res, result);
}));

orgLinksRouter.get('/', handle('list', async (req, res) => {
    const parsed = listLinksQuerySchema.safeParse(req.query);
    if (!parsed.success) return void invalid(res);
    send(res, await listLinks(req.user!.sub, String(req.params.orgId), parsed.data));
}));

orgLinksRouter.get('/:id', handle('get', async (req, res) => {
    if (!linkIdSchema.safeParse(req.params.id).success) return void res.status(404).json({ error: 'Lien introuvable.' });
    send(res, await getLink(req.user!.sub, String(req.params.orgId), String(req.params.id)));
}));

orgLinksRouter.patch('/:id', handle('update', async (req, res) => {
    const parsed = updateLinkSchema.safeParse(req.body);
    if (!parsed.success || !linkIdSchema.safeParse(req.params.id).success) return void invalid(res);
    send(res, await updateLink(req.user!.sub, String(req.params.orgId), String(req.params.id), parsed.data));
}));

orgLinksRouter.delete('/:id', handle('revoke', async (req, res) => {
    if (!linkIdSchema.safeParse(req.params.id).success) return void res.status(404).json({ error: 'Lien introuvable.' });
    send(res, await revokeLink(req.user!.sub, String(req.params.orgId), String(req.params.id)));
}));

// ---------------------------------------------------------------------------
// Destinataires : /api/links
// ---------------------------------------------------------------------------

export const receivedLinksRouter = Router();

const NOT_FOUND = { error: 'Lien invalide ou expiré.' };

receivedLinksRouter.get('/received', handle('received', async (req, res) => {
    send(res, await listReceived(req.user!.sub));
}));

receivedLinksRouter.post('/:id/open', handle('recipient open', async (req, res) => {
    if (!linkIdSchema.safeParse(req.params.id).success) return void res.status(404).json(NOT_FOUND);
    send(res, await openForRecipient(req.user!.sub, String(req.params.id)));
}));

receivedLinksRouter.post('/:id/items/:itemId/download', handle('recipient download', async (req, res) => {
    if (!linkIdSchema.safeParse(req.params.id).success) return void res.status(404).json(NOT_FOUND);
    send(res, await downloadForRecipient(req.user!.sub, String(req.params.id), String(req.params.itemId)));
}));

// ---------------------------------------------------------------------------
// Public : /api/public/links (monté AVANT authMiddleware)
// ---------------------------------------------------------------------------

export const publicLinksRouter = Router();

const clientKey = (req: Request) => (req.ip ? ipKeyGenerator(req.ip) : 'unknown');

publicLinksRouter.use(rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    keyGenerator: clientKey,
    message: { error: 'Trop de requêtes, réessayez dans un instant.' },
    standardHeaders: true,
    legacyHeaders: false,
}));

// Essais de mot de passe : 10 échecs par 15 min, par adresse et par lien.
// Au-delà de 100 échecs en 24 h, toutes adresses confondues, le service
// suspend le lien.
const authFailureLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `${clientKey(req)}|${String(req.params.id)}`,
    message: { error: 'Trop de tentatives, réessayez plus tard.' },
    standardHeaders: true,
    legacyHeaders: false,
});

/** AUTH_lien, en en-tête seulement : jamais dans une URL (journaux, historique). */
function readAuth(req: Request): string | null {
    const parsed = linkAuthSchema.safeParse(req.get('x-link-auth'));
    return parsed.success ? parsed.data : null;
}

publicLinksRouter.get('/:id', handle('public info', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!linkIdSchema.safeParse(req.params.id).success) return void res.status(404).json(NOT_FOUND);
    send(res, await publicInfo(String(req.params.id)));
}));

publicLinksRouter.post('/:id/open', authFailureLimiter, handle('public open', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const auth = readAuth(req);
    if (!auth || !linkIdSchema.safeParse(req.params.id).success) return void res.status(404).json(NOT_FOUND);
    send(res, await publicOpen(String(req.params.id), auth));
}));

publicLinksRouter.post('/:id/items/:itemId/download', authFailureLimiter, handle('public download', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const auth = readAuth(req);
    if (!auth || !linkIdSchema.safeParse(req.params.id).success) return void res.status(404).json(NOT_FOUND);
    send(res, await publicDownload(String(req.params.id), String(req.params.itemId), auth, `ip:${clientKey(req)}`));
}));
