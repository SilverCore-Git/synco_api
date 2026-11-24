import { Router, Request, Response } from 'express';
import { z } from 'zod';
import authMiddleware from '../middleware/authMiddleware.js';
import { checkAgendaEnabled } from '../middleware/agendaModule.js';
import {
    requestAccess,
    inviteAccess,
    respondToGrant,
    revokeGrant,
    listMyGrants,
    setGrantColor
} from '../services/calendarAccessService.js';

const router = Router();
router.use(authMiddleware);

const levelSchema = z.enum(['READ', 'WRITE']);
const colorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

const requestSchema = z.object({ ownerId: z.string(), level: levelSchema });
const inviteSchema = z.object({ granteeId: z.string(), level: levelSchema });
const respondSchema = z.object({ action: z.enum(['ACCEPT', 'DECLINE']), level: levelSchema.optional() });
const colorPatchSchema = z.object({ color: colorSchema });

function handleResult(res: Response, result: { ok: boolean; status?: number; error?: string; data?: any }, successStatus: number, wrap?: (data: any) => any) {
    if (!result.ok) {
        res.status(result.status!).json({ error: result.error });
        return;
    }
    res.status(successStatus).json(wrap ? wrap(result.data) : result.data);
}

// GET /:orgId/agenda/access
router.get('/:orgId/agenda/access', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const result = await listMyGrants(userId, orgId);
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[GET /agenda/access]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/agenda/access/request
router.post('/:orgId/agenda/access/request', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const parsed = requestSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await requestAccess(userId, orgId, parsed.data.ownerId, parsed.data.level);
        handleResult(res, result, 201, (grant) => ({ grant }));
    } catch (error) {
        console.error('[POST /agenda/access/request]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/agenda/access/invite
router.post('/:orgId/agenda/access/invite', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const parsed = inviteSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await inviteAccess(userId, orgId, parsed.data.granteeId, parsed.data.level);
        handleResult(res, result, 201, (grant) => ({ grant }));
    } catch (error) {
        console.error('[POST /agenda/access/invite]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// PATCH /:orgId/agenda/access/:grantId/respond
router.patch('/:orgId/agenda/access/:grantId/respond', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const grantId = String(req.params.grantId);
        const userId = req.user!.sub;
        const parsed = respondSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await respondToGrant(userId, orgId, grantId, parsed.data.action, parsed.data.level);
        handleResult(res, result, 200, (grant) => ({ grant }));
    } catch (error) {
        console.error('[PATCH /agenda/access/:grantId/respond]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// PATCH /:orgId/agenda/access/:grantId/color
router.patch('/:orgId/agenda/access/:grantId/color', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const grantId = String(req.params.grantId);
        const userId = req.user!.sub;
        const parsed = colorPatchSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid data' });
            return;
        }

        const result = await setGrantColor(userId, orgId, grantId, parsed.data.color);
        handleResult(res, result, 200, (grant) => ({ grant }));
    } catch (error) {
        console.error('[PATCH /agenda/access/:grantId/color]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/agenda/access/:grantId
router.delete('/:orgId/agenda/access/:grantId', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const grantId = String(req.params.grantId);
        const userId = req.user!.sub;
        const result = await revokeGrant(userId, orgId, grantId);
        handleResult(res, result, 200, ({ grantId }) => ({ success: true, grantId }));
    } catch (error) {
        console.error('[DELETE /agenda/access/:grantId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

export default router;
