import express, { Router, type Request, type Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { ServiceResult } from '../services/ai/serviceResult.js';
import { checkFilesEnabled } from '../middleware/filesModule.js';
import {
    baseDownload, cancelRequest, createRequest, getSecret, isRelayResponse, listForFile, memberRevocation, memberTimestamp,
    proofForFile, publicOpen, publicRevocation, publicSign, publicTimestamp, publicUpload, sealInfo, selfSign, selfUpload, type ClientMeta,
} from '../services/signature/signatureService.js';
import type { RelayResponse } from '../services/signature/relays.js';
import { MAX_TSQ_BYTES, revocationRequestSchema } from '../services/signature/relays.js';
import {
    createRequestSchema, listQuerySchema, publicSignSchema, publicUploadSchema, requestAuthSchema, requestIdSchema, selfSignSchema, selfUploadSchema,
} from '../services/signature/schemas.js';

/**
 * Signature électronique des PDF (vibe/features/E_SIGNATURE_FEATURE.md §6).
 *
 *   /api/orgs/:orgId/signatures   demandes d'un fichier, création (membres)
 *   /api/signatures               gestion, preuve, signature directe, relais (membres)
 *   /api/public/signatures        share.synco.one, sans compte (monté AVANT authMiddleware)
 */

function send<T>(res: Response, result: ServiceResult<T>): void {
    if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
    }
    res.json(result.data);
}

function sendRelay(res: Response, relay: RelayResponse): void {
    res.status(relay.status).type(relay.contentType).send(Buffer.from(relay.body));
}

const handle = (label: string, run: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
        try {
            await run(req, res);
        } catch (error) {
            console.error(`[signatures] ${label} :`, error);
            if (!res.headersSent) res.status(500).json({ error: 'Server error' });
        }
    };

const invalid = (res: Response) => res.status(400).json({ error: 'Requête invalide.' });
const clientMeta = (req: Request): ClientMeta => ({ ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null });
const clientKey = (req: Request) => (req.ip ? ipKeyGenerator(req.ip) : 'unknown');
const userKey = (req: Request) => req.user?.sub || clientKey(req);

const limiter = (windowMs: number, limit: number, keyGenerator: (req: Request) => string) => rateLimit({
    windowMs, limit, keyGenerator,
    message: { error: 'Trop de requêtes, réessayez dans un instant.' },
    standardHeaders: true,
    legacyHeaders: false,
});

const tsq = express.raw({ type: 'application/timestamp-query', limit: MAX_TSQ_BYTES });
const bytesOf = (req: Request): Uint8Array | null => (Buffer.isBuffer(req.body) && req.body.length > 0 ? new Uint8Array(req.body) : null);

// ---------------------------------------------------------------------------
// /api/orgs/:orgId/signatures
// ---------------------------------------------------------------------------

export const orgSignaturesRouter = Router({ mergeParams: true });
orgSignaturesRouter.use(checkFilesEnabled);

orgSignaturesRouter.get('/', handle('list', async (req, res) => {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) return void invalid(res);
    send(res, await listForFile(req.user!.sub, String(req.params.orgId), parsed.data.fileId));
}));

orgSignaturesRouter.post('/', limiter(60 * 60 * 1000, 60, userKey), handle('create', async (req, res) => {
    const parsed = createRequestSchema.safeParse(req.body);
    if (!parsed.success) return void invalid(res);
    const result = await createRequest(req.user!.sub, String(req.params.orgId), parsed.data);
    if (result.ok) res.status(201);
    send(res, result);
}));

// ---------------------------------------------------------------------------
// /api/signatures
// ---------------------------------------------------------------------------

export const signaturesRouter = Router();
const memberSignLimiter = limiter(60 * 1000, 20, userKey);
const memberRelayLimiter = limiter(60 * 1000, 60, userKey);

signaturesRouter.get('/seal', handle('seal', async (_req, res) => {
    send(res, await sealInfo());
}));

signaturesRouter.post('/self/sign', memberSignLimiter, handle('self sign', async (req, res) => {
    const parsed = selfSignSchema.safeParse(req.body);
    if (!parsed.success) return void invalid(res);
    send(res, await selfSign(req.user!.sub, parsed.data, clientMeta(req)));
}));

// PDF signé par le membre : ticket d'envoi sous la même DEK, admis malgré une demande en attente.
signaturesRouter.post('/self/upload', memberSignLimiter, handle('self upload', async (req, res) => {
    const parsed = selfUploadSchema.safeParse(req.body);
    if (!parsed.success) return void invalid(res);
    send(res, await selfUpload(req.user!.sub, parsed.data));
}));

signaturesRouter.post('/timestamp', memberRelayLimiter, tsq, handle('timestamp', async (req, res) => {
    const query = bytesOf(req);
    if (!query) return void invalid(res);
    const relay = await memberTimestamp(query);
    if (!relay) return void res.status(503).json({ error: 'Signature non configurée.' });
    sendRelay(res, relay);
}));

signaturesRouter.post('/revocation', memberRelayLimiter, handle('revocation', async (req, res) => {
    const parsed = revocationRequestSchema.safeParse(req.body);
    if (!parsed.success) return void invalid(res);
    const relay = await memberRevocation(parsed.data);
    if (!relay) return void res.status(503).json({ error: 'Signature non configurée.' });
    sendRelay(res, relay);
}));

signaturesRouter.get('/files/:fileId/proof', handle('proof', async (req, res) => {
    send(res, await proofForFile(req.user!.sub, String(req.params.fileId)));
}));

signaturesRouter.get('/:id/secret', handle('secret', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!requestIdSchema.safeParse(req.params.id).success) return void res.status(404).json({ error: 'Demande introuvable.' });
    send(res, await getSecret(req.user!.sub, String(req.params.id)));
}));

signaturesRouter.get('/:id/base', handle('base', async (req, res) => {
    if (!requestIdSchema.safeParse(req.params.id).success) return void res.status(404).json({ error: 'Demande introuvable.' });
    send(res, await baseDownload(req.user!.sub, String(req.params.id)));
}));

signaturesRouter.post('/:id/cancel', handle('cancel', async (req, res) => {
    if (!requestIdSchema.safeParse(req.params.id).success) return void res.status(404).json({ error: 'Demande introuvable.' });
    send(res, await cancelRequest(req.user!.sub, String(req.params.id), clientMeta(req)));
}));

// ---------------------------------------------------------------------------
// /api/public/signatures (sans compte)
// ---------------------------------------------------------------------------

export const publicSignaturesRouter = Router();
const NOT_FOUND = { error: 'Demande de signature invalide ou expirée.' };

publicSignaturesRouter.use(limiter(60 * 1000, 60, clientKey));
publicSignaturesRouter.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Mauvaises preuves : 10 par 15 min, par adresse et par demande ; au-delà de 100 sur 24 h, le service suspend.
const authFailureLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `${clientKey(req)}|${String(req.params.id)}`,
    message: { error: 'Trop de tentatives, réessayez plus tard.' },
    standardHeaders: true,
    legacyHeaders: false,
});

/** AUTH_sig, en en-tête seulement : jamais dans une URL. */
function readAuth(req: Request): string | null {
    if (!requestIdSchema.safeParse(req.params.id).success) return null;
    const parsed = requestAuthSchema.safeParse(req.get('x-signature-auth'));
    return parsed.success ? parsed.data : null;
}

publicSignaturesRouter.post('/:id/open', authFailureLimiter, handle('public open', async (req, res) => {
    const auth = readAuth(req);
    if (!auth) return void res.status(404).json(NOT_FOUND);
    send(res, await publicOpen(String(req.params.id), auth, clientMeta(req)));
}));

publicSignaturesRouter.post('/:id/sign', authFailureLimiter, handle('public sign', async (req, res) => {
    const auth = readAuth(req);
    if (!auth) return void res.status(404).json(NOT_FOUND);
    const parsed = publicSignSchema.safeParse(req.body);
    if (!parsed.success) return void invalid(res);
    send(res, await publicSign(String(req.params.id), auth, parsed.data, clientMeta(req)));
}));

publicSignaturesRouter.post('/:id/timestamp', authFailureLimiter, tsq, handle('public timestamp', async (req, res) => {
    const auth = readAuth(req);
    if (!auth) return void res.status(404).json(NOT_FOUND);
    const query = bytesOf(req);
    if (!query) return void invalid(res);
    const result = await publicTimestamp(String(req.params.id), auth, query, clientMeta(req));
    if (isRelayResponse(result)) sendRelay(res, result);
    else send(res, result);
}));

publicSignaturesRouter.post('/:id/revocation', authFailureLimiter, handle('public revocation', async (req, res) => {
    const auth = readAuth(req);
    if (!auth) return void res.status(404).json(NOT_FOUND);
    const parsed = revocationRequestSchema.safeParse(req.body);
    if (!parsed.success) return void invalid(res);
    const result = await publicRevocation(String(req.params.id), auth, parsed.data, clientMeta(req));
    if (isRelayResponse(result)) sendRelay(res, result);
    else send(res, result);
}));

publicSignaturesRouter.post('/:id/upload', authFailureLimiter, handle('public upload', async (req, res) => {
    const auth = readAuth(req);
    if (!auth) return void res.status(404).json(NOT_FOUND);
    const parsed = publicUploadSchema.safeParse(req.body);
    if (!parsed.success) return void invalid(res);
    send(res, await publicUpload(String(req.params.id), auth, parsed.data, clientMeta(req)));
}));
