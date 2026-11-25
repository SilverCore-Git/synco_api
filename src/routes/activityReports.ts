/**
 * Rapports d'activité — e-mails récurrents que l'utilisateur se compose.
 *
 * Toutes les routes sont strictement personnelles : un rapport appartient à
 * son créateur, et `ownedReport` est le seul point d'entrée par lequel on
 * charge un rapport à partir d'un id fourni par le client.
 */
import express, { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import authMiddleware from '../middleware/authMiddleware.js';
import {
    CreateReportSchema,
    UpdateReportSchema,
    ToggleReportSchema,
} from '../schemas/activityReports.js';
import { generateReport, loadReport } from '../services/activityReport/generate.js';
import {
    reportInclude,
    createActivityReport,
    updateActivityReport,
    setActivityReportEnabled,
    deleteActivityReport,
    sendTestActivityReport,
} from '../services/activityReportService.js';

const router = express.Router();

/** Charge un rapport en vérifiant qu'il appartient bien à l'appelant. */
async function ownedReport(reportId: string, userId: string) {
    const report = await prisma.activityReport.findFirst({
        where: { id: reportId, userId },
        include: reportInclude,
    });
    return report;
}

// GET /api/activity-reports
router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const reports = await prisma.activityReport.findMany({
            where: { userId: req.user!.sub },
            include: reportInclude,
            orderBy: { createdAt: 'asc' },
        });
        res.status(200).json(reports);
    } catch (error) {
        console.error('[GET /activity-reports]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// GET /api/activity-reports/:id
router.get('/:id', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const report = await ownedReport(String(req.params.id), req.user!.sub);
        if (!report) {
            res.status(404).json({ error: 'Rapport introuvable.' });
            return;
        }
        res.status(200).json(report);
    } catch (error) {
        console.error('[GET /activity-reports/:id]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/activity-reports
router.post('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const validated = CreateReportSchema.parse(req.body);
        const userId = req.user!.sub;

        const result = await createActivityReport(userId, validated.organizationId, validated);
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }

        res.status(201).json(result.data);
    } catch (error) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: error.issues });
            return;
        }
        console.error('[POST /activity-reports]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// PUT /api/activity-reports/:id
router.put('/:id', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const existing = await ownedReport(String(req.params.id), userId);
        if (!existing) {
            res.status(404).json({ error: 'Rapport introuvable.' });
            return;
        }

        const validated = UpdateReportSchema.parse(req.body);

        const result = await updateActivityReport(existing, validated);
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }
        const report = result.data;

        res.status(200).json(report);
    } catch (error) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: error.issues });
            return;
        }
        console.error('[PUT /activity-reports/:id]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// PATCH /api/activity-reports/:id/enabled — l'interrupteur de la liste
router.patch('/:id/enabled', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const existing = await ownedReport(String(req.params.id), userId);
        if (!existing) {
            res.status(404).json({ error: 'Rapport introuvable.' });
            return;
        }

        const { enabled } = ToggleReportSchema.parse(req.body);

        const report = await setActivityReportEnabled(existing, enabled);

        res.status(200).json(report);
    } catch (error) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: error.issues });
            return;
        }
        console.error('[PATCH /activity-reports/:id/enabled]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// DELETE /api/activity-reports/:id
router.delete('/:id', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const result = await deleteActivityReport(req.user!.sub, undefined, String(req.params.id));
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }

        res.status(204).send();
    } catch (error) {
        console.error('[DELETE /activity-reports/:id]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/activity-reports/:id/preview — rend sans envoyer
router.post('/:id/preview', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const owned = await ownedReport(String(req.params.id), req.user!.sub);
        if (!owned) {
            res.status(404).json({ error: 'Rapport introuvable.' });
            return;
        }

        const report = await loadReport(owned.id);
        if (!report) {
            res.status(404).json({ error: 'Rapport introuvable.' });
            return;
        }

        const generated = await generateReport(report);
        res.status(200).json({
            subject: generated.subject,
            html: generated.html,
            totalItems: generated.totalItems,
            window: generated.window,
        });
    } catch (error) {
        console.error('[POST /activity-reports/:id/preview]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/activity-reports/:id/test — envoie maintenant
router.post('/:id/test', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const result = await sendTestActivityReport(req.user!.sub, undefined, String(req.params.id));
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }
        const { outcome, totalItems } = result.data;

        res.status(200).json({ outcome, totalItems });
    } catch (error) {
        console.error('[POST /activity-reports/:id/test]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

export default router;
