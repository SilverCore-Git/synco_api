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
import getPermission from '../utils/getPermission.js';
import { isSpaceMember } from '@/utils/access.js';
import {
    CreateReportSchema,
    UpdateReportSchema,
    ToggleReportSchema,
} from '../schemas/activityReports.js';
import { computeNextRunAt, type ReportSchedule } from '../services/activityReport/schedule.js';
import { generateReport, generateAndSend, loadReport } from '../services/activityReport/generate.js';

const router = express.Router();

/** Un utilisateur ne peut pas transformer son compte en générateur d'e-mails. */
const MAX_REPORTS_PER_USER = 5;

const reportInclude = {
    sections: { orderBy: { position: 'asc' } },
    organization: { select: { id: true, name: true } },
    space: { select: { id: true, name: true } },
} as const;

/** Charge un rapport en vérifiant qu'il appartient bien à l'appelant. */
async function ownedReport(reportId: string, userId: string) {
    const report = await prisma.activityReport.findFirst({
        where: { id: reportId, userId },
        include: reportInclude,
    });
    return report;
}

function scheduleOf(input: {
    rhythm: string;
    sendTimes: number[];
    activeWeekdays: number[];
    intervalHours?: number | null;
    activeFromMinute?: number | null;
    activeUntilMinute?: number | null;
    dayOfMonth?: number | null;
    timezone: string;
    startsAt?: Date | null;
    endsAt?: Date | null;
}): ReportSchedule {
    return {
        rhythm: input.rhythm as ReportSchedule['rhythm'],
        sendTimes: input.sendTimes,
        activeWeekdays: input.activeWeekdays,
        intervalHours: input.intervalHours ?? null,
        activeFromMinute: input.activeFromMinute ?? null,
        activeUntilMinute: input.activeUntilMinute ?? null,
        dayOfMonth: input.dayOfMonth ?? null,
        timezone: input.timezone,
        startsAt: input.startsAt ?? null,
        endsAt: input.endsAt ?? null,
    };
}

/**
 * La portée demandée doit être accessible à l'appelant au moment où il la
 * choisit. Ça ne dispense pas du contrôle par élément à la génération : une
 * permission peut être retirée entre-temps.
 */
async function canUseScope(userId: string, orgId: string, spaceId?: string | null): Promise<boolean> {
    const permission = await getPermission(userId, {
        orgId,
        ...(spaceId ? { spaceId } : {}),
    });
    // Membre de l'espace, pas seulement de l'org (audit QA8).
    return permission !== null && (!spaceId || await isSpaceMember(userId, spaceId, permission));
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

        const existing = await prisma.activityReport.count({ where: { userId } });
        if (existing >= MAX_REPORTS_PER_USER) {
            res.status(409).json({ error: `Vous ne pouvez pas dépasser ${MAX_REPORTS_PER_USER} rapports.` });
            return;
        }

        if (!(await canUseScope(userId, validated.organizationId, validated.spaceId))) {
            res.status(403).json({ error: "Vous n'avez pas accès à cette portée." });
            return;
        }

        const { sections, ...reportData } = validated;

        const report = await prisma.activityReport.create({
            data: {
                ...reportData,
                userId,
                // Calculée à la création : sans ça, le rapport resterait inerte
                // jusqu'au rattrapage du poller.
                nextRunAt: computeNextRunAt(scheduleOf(validated), new Date()),
                sections: {
                    create: sections.map(s => ({
                        type: s.type,
                        position: s.position,
                        enabled: s.enabled,
                        customTitle: s.customTitle ?? null,
                        displayMode: s.displayMode,
                        itemLimit: s.itemLimit,
                        hideWhenEmpty: s.hideWhenEmpty,
                        filters: s.filters,
                    })),
                },
            },
            include: reportInclude,
        });

        res.status(201).json(report);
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

        if (validated.spaceId !== undefined
            && !(await canUseScope(userId, existing.organizationId, validated.spaceId))) {
            res.status(403).json({ error: "Vous n'avez pas accès à cette portée." });
            return;
        }

        const { sections, ...reportData } = validated;

        // Les sections sont remplacées en bloc : le client renvoie l'ordre
        // complet, et un diff par id compliquerait le réordonnancement sans
        // rien apporter sur des listes de vingt entrées au plus.
        const report = await prisma.$transaction(async tx => {
            await tx.activityReportSection.deleteMany({ where: { reportId: existing.id } });
            return tx.activityReport.update({
                where: { id: existing.id },
                data: {
                    ...reportData,
                    nextRunAt: validated.enabled
                        ? computeNextRunAt(scheduleOf(validated), new Date())
                        : null,
                    sections: {
                        create: sections.map(s => ({
                            type: s.type,
                            position: s.position,
                            enabled: s.enabled,
                            customTitle: s.customTitle ?? null,
                            displayMode: s.displayMode,
                            itemLimit: s.itemLimit,
                            hideWhenEmpty: s.hideWhenEmpty,
                            filters: s.filters,
                        })),
                    },
                },
                include: reportInclude,
            });
        });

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

        const report = await prisma.activityReport.update({
            where: { id: existing.id },
            data: {
                enabled,
                // Réactiver repart de maintenant : on ne rattrape pas les
                // envois de la période de suspension.
                nextRunAt: enabled ? computeNextRunAt(scheduleOf(existing), new Date()) : null,
                ...(enabled ? { lastSentAt: new Date() } : {}),
            },
            include: reportInclude,
        });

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
        const existing = await ownedReport(String(req.params.id), req.user!.sub);
        if (!existing) {
            res.status(404).json({ error: 'Rapport introuvable.' });
            return;
        }

        await prisma.activityReport.delete({ where: { id: existing.id } });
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
        const owned = await ownedReport(String(req.params.id), req.user!.sub);
        if (!owned) {
            res.status(404).json({ error: 'Rapport introuvable.' });
            return;
        }

        // `force` : un test doit partir même quand il n'y a rien à dire,
        // sinon l'utilisateur conclut que la fonctionnalité ne marche pas.
        const { outcome, totalItems } = await generateAndSend(owned.id, { force: true });

        if (outcome === 'SKIPPED_NO_EMAIL') {
            res.status(409).json({ error: 'Aucune adresse e-mail sur votre compte.' });
            return;
        }
        if (outcome === 'FAILED') {
            res.status(502).json({ error: "L'envoi a échoué." });
            return;
        }

        res.status(200).json({ outcome, totalItems });
    } catch (error) {
        console.error('[POST /activity-reports/:id/test]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

export default router;
