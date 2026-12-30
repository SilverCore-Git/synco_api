import { Router, Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import {
    claimRotation, commitRotation, listChain, listPending, listRecipients, stageCopies, type CopyInput, type RotationFailure,
} from '@/services/keyRotation/keyRotationService.js';

/**
 * Rotation des clés de salon et d'espace (synco_ai_runtime/docs/plan/14 §5.1). Aucune clé ne passe ici : des
 * enveloppes `pq1` ou RSA-OAEP que le serveur ne peut pas ouvrir et un maillon `skc1` qu'il ne peut pas vérifier.
 * Montage : `app.use('/api/e2ee', …)` après `authMiddleware` et `banMiddleware`.
 */
const router = Router();

const limiter = (max: number) => rateLimit({
    windowMs: 60 * 1000,
    max,
    keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
    message: { error: 'Trop de requêtes, réessayez dans un instant.' },
    standardHeaders: true,
    legacyHeaders: false,
});

const KINDS = new Set(['thread', 'space']);
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function send(res: Response, f: RotationFailure): void {
    res.status(f.status).json(f.retryAfter === undefined ? { error: f.error } : { error: f.error, retryAfter: f.retryAfter });
}

const bad = (res: Response) => { res.status(400).json({ error: 'invalid_body' }); };

router.post('/key-rotations/:kind/:ref/claim', limiter(30), async (req: Request, res: Response) => {
    const kind = String(req.params.kind), ref = String(req.params.ref);
    if (!KINDS.has(kind) || !ID.test(ref)) return bad(res);
    const body = (req.body ?? {}) as { manual?: unknown };
    if (body.manual !== undefined && body.manual !== true) return bad(res);
    const r = await claimRotation(req.user!.sub, kind as 'thread' | 'space', ref, body.manual === true);
    if (!r.ok) return send(res, r);
    res.json(r.data);
});

router.get('/key-rotations/pending', async (req: Request, res: Response) => {
    const orgId = typeof req.query.orgId === 'string' ? req.query.orgId : '';
    if (!ID.test(orgId)) return bad(res);
    const r = await listPending(req.user!.sub, orgId);
    if (!r.ok) return send(res, r);
    res.json(r.data);
});

router.get('/key-rotations/:rotationId/recipients', async (req: Request, res: Response) => {
    const cursor = typeof req.query.cursor === 'string' && req.query.cursor.length <= 128 ? req.query.cursor : undefined;
    const r = await listRecipients(req.user!.sub, String(req.params.rotationId), cursor);
    if (!r.ok) return send(res, r);
    res.json(r.data);
});

router.post('/key-rotations/:rotationId/copies', limiter(60), async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { epoch?: unknown; copies?: unknown };
    if (typeof body.epoch !== 'number' || !Array.isArray(body.copies)) return bad(res);
    const copies: CopyInput[] = [];
    for (const c of body.copies as unknown[]) {
        const o = c as { userId?: unknown; encryptedKey?: unknown } | null;
        if (!o || typeof o.userId !== 'string' || typeof o.encryptedKey !== 'string') return bad(res);
        copies.push({ userId: o.userId, encryptedKey: o.encryptedKey });
    }
    const r = await stageCopies(req.user!.sub, String(req.params.rotationId), body.epoch, copies);
    if (!r.ok) return send(res, r);
    res.status(201).json(r.data);
});

router.post('/key-rotations/:rotationId/commit', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { epoch?: unknown; commitment?: unknown; signature?: unknown; chain?: unknown };
    if (typeof body.epoch !== 'number') return bad(res);
    const r = await commitRotation(req.user!.sub, String(req.params.rotationId), { epoch: body.epoch, commitment: body.commitment, signature: body.signature, chain: body.chain });
    if (!r.ok) return send(res, r);
    res.json(r.data);
});

router.get('/key-chain/:kind/:ref', limiter(120), async (req: Request, res: Response) => {
    const kind = String(req.params.kind), ref = String(req.params.ref);
    if (!KINDS.has(kind) || !ID.test(ref)) return bad(res);
    const from = req.query.from === undefined ? undefined : Number(req.query.from);
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if ((from !== undefined && (!Number.isSafeInteger(from) || from < 1)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return bad(res);
    const r = await listChain(req.user!.sub, kind as 'thread' | 'space', ref, from, limit);
    if (!r.ok) return send(res, r);
    res.json(r.data);
});

export default router;
