import { createRecentAuth } from '../middleware/recentAuthMiddleware.js';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { buildCatalogPayload, buildRegister } from '../privacy/catalogExport.js';
import { ADMIN_LOG_PAGE, listAdminLog, logAdminAction } from '../privacy/adminLog.js';
import { ExportRefused, generateExport } from '../privacy/exportService.js';
import { ManualPurgeRefused, executePurge, previewPurge, type PurgeOpsDeps } from '../privacy/manualPurge.js';
import { allAlerts, buildOverview, listJobs } from '../privacy/overview.js';
import { searchOrgs } from '../privacy/orgSearch.js';
import { defaultPrivacyRouteDeps, type PrivacyRouteDeps } from '../privacy/privacyWiring.js';
import {
    RequestRefused,
    createRequestByAdmin,
    eraseForRequest,
    exportForRequest,
    getRequest,
    listRequests,
    openSubjectFile,
    readSubjectFile,
    updateRequest,
    type RequestErrorCode,
} from '../privacy/privacyRequests.js';
import { StudyRefused, cancelStudy, runStudy, startStudy, studyProgress } from '../privacy/sizeStudy.js';
import { RetentionRefused, describeOrgRetention, describeRetention, resetRetention, setRetention } from '../privacy/retentionAdmin.js';

/**
 * Back-end RGPD de synco_admin (C2 §6, PC63), monté sous `/api/admin/privacy` derrière
 * authMiddleware, banMiddleware et adminMiddleware (tout admin entre ici).
 *
 * Deux niveaux de droit (C2 §6, Q5, PC67) :
 * - « admin » : agrégats et surveillance, en lecture (catalog, overview, orgs, jobs, alerts, audit-log) ;
 * - « référent données » (`PrivacyGrant`, donné par le super-admin, que celui-ci a de droit) : TOUTES
 *   les actions sensibles (purge manuelle, durées, demandes, fiche personne, export, effacement).
 * Les modérateurs n'ont aucun accès. Chaque action sensible est journalisée (`PrivacyAdminLog`).
 * Aucune route n'écrit ni ne supprime le journal. Aucune donnée de contenu : effectifs, octets, dates de passage.
 */

const REFERENT_REQUIRED = { error: 'referent_required' } as const;

const NOT_FOUND = 404;
const REQUEST_STATUS: Readonly<Record<RequestErrorCode, number>> = {
    not_found: 404,
    invalid_input: 400,
    invalid_transition: 409,
    user_unknown: 404,
    identity_not_confirmed: 409,
    not_open: 409,
    no_account: 409,
    subject_file_open: 409,
    subject_file_closed: 403,
    reason_required: 400,
    already_open: 409,
    extension_used: 409,
    wrong_type: 409,
    confirm_phrase: 400,
    org_owner: 409,
    super_admin: 403,
    identity_failed: 502,
    notify_failed: 503,
};

const PURGE_STATUS: Readonly<Record<string, number>> = {
    unknown_type: 404, not_purgeable: 400, org_not_supported: 400, unknown_org: 404, reason_required: 400,
    invalid_preview: 409, retention_changed: 409, nothing_to_purge: 409, busy: 409, failed: 500,
};

const RETENTION_STATUS: Readonly<Record<string, number>> = {
    unknown_type: 404, not_adjustable: 403, org_not_supported: 400, unknown_org: 404, days_invalid: 400,
    out_of_bounds: 400, reason_required: 400, invalid_preview: 409,
};

/** Traduit les refus métier en réponses ; tout le reste est une erreur serveur SANS détail. */
export function respondError(res: Response, error: unknown): void {
    if (error instanceof RequestRefused) {
        res.status(REQUEST_STATUS[error.code]).json({ error: error.code });
    } else if (error instanceof ManualPurgeRefused) {
        res.status(PURGE_STATUS[error.code] ?? 400).json({ error: error.code });
    } else if (error instanceof RetentionRefused) {
        res.status(RETENTION_STATUS[error.code] ?? 400).json({ error: error.code });
    } else if (error instanceof StudyRefused) {
        res.status(409).json({ error: error.code });
    } else if (error instanceof ExportRefused) {
        res.status(error.code === 'too_many' ? 429 : error.code === 'not_found' ? NOT_FOUND : error.code === 'expired' ? 410 : 409).json({ error: error.code });
    } else {
        console.error('[adminPrivacy]', error instanceof Error ? error.name : 'error');
        res.status(500).json({ error: 'internal_error' });
    }
}

const param = (req: Request, name: string): string => {
    const value = req.params[name];
    return typeof value === 'string' ? value : '';
};
const queryString = (req: Request, name: string): string | undefined => {
    const value = req.query[name];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
};
const bodyOf = (req: Request): Record<string, unknown> => (typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {});

export function createAdminPrivacyRouter(deps: PrivacyRouteDeps): Router {
    const router = Router();
    const actor = (req: Request): string | null => req.user?.sub ?? null;

    /** Super-admin de droit, sinon `PrivacyGrant`. Sans identité : jamais référent (et sans toucher la base). */
    const isReferent = async (userId: string | null): Promise<boolean> => {
        if (!userId) return false;
        if (userId === deps.superAdminId()) return true;
        return Boolean(await (await deps.db()).privacyGrant.findUnique({ where: { userId }, select: { userId: true } }));
    };

    const wrap = (handler: (req: Request, res: Response) => Promise<void>): RequestHandler => (req, res, next) => {
        handler(req, res).catch((error: unknown) => {
            if (res.headersSent) next(error);
            else respondError(res, error);
        });
    };

    const requireReferent: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
        isReferent(actor(req)).then((ok) => {
            if (ok) next();
            else res.status(403).json(REFERENT_REQUIRED);
        }).catch((error: unknown) => respondError(res, error));
    };

    /** Actions destructrices ou qui ouvrent des données personnelles : en-tête de réauthentification vérifié (PC167). */
    const recentAuth = createRecentAuth(() => deps.now().getTime());

    const requireSuperAdmin: RequestHandler = (req, res, next) => {
        if (actor(req) === deps.superAdminId()) next();
        else res.status(403).json({ error: 'super_admin_required' });
    };

    // ───── Lecture (tout admin) ─────

    router.get('/catalog', wrap(async (req, res) => {
        const { format } = req.query;
        if (format === undefined || format === 'catalog') {
            // Notes et failles connues du catalogue : réservées au référent (C2 §6).
            res.json(buildCatalogPayload(undefined, { includeFindings: await isReferent(actor(req)) }));
            return;
        }
        if (format === 'register') {
            res.json(buildRegister());
            return;
        }
        res.status(400).json({ error: 'format inconnu', allowed: ['catalog', 'register'] });
    }));

    router.get('/access', wrap(async (req, res) => {
        res.json({ referent: await isReferent(actor(req)), superAdmin: actor(req) === deps.superAdminId() });
    }));

    router.get('/overview', wrap(async (req, res) => {
        res.json(await buildOverview(await deps.db(), queryString(req, 'orgId') ?? null));
    }));

    router.get('/orgs', wrap(async (req, res) => {
        res.json(await searchOrgs(await deps.db(), queryString(req, 'search') ?? '', queryString(req, 'cursor'), deps.now()));
    }));

    router.get('/jobs', wrap(async (_req, res) => {
        res.json({ jobs: await listJobs(await deps.db(), await deps.tasks(), deps.now()) });
    }));

    router.get('/alerts', wrap(async (_req, res) => {
        res.json({ alerts: await allAlerts(await deps.db(), await deps.tasks(), deps.now()) });
    }));

    router.get('/audit-log', wrap(async (req, res) => {
        res.json(await listAdminLog(await deps.db(), queryString(req, 'cursor'), Math.min(Number(queryString(req, 'limit')) || ADMIN_LOG_PAGE, 100)));
    }));

    // ───── Référents (super-admin) ─────

    router.get('/referents', requireSuperAdmin, wrap(async (_req, res) => {
        const rows = await (await deps.db()).privacyGrant.findMany({ orderBy: { grantedAt: 'asc' }, take: 200 });
        res.json({ referents: rows.map((row) => ({ userId: row.userId, grantedBy: row.grantedBy, grantedAt: row.grantedAt.toISOString() })) });
    }));

    router.put('/referents/:userId', requireSuperAdmin, wrap(async (req, res) => {
        const db = await deps.db();
        const userId = param(req, 'userId');
        if (!(await db.user.findUnique({ where: { id: userId }, select: { id: true } }))) {
            res.status(404).json({ error: 'user_unknown' });
            return;
        }
        // Le référent est d'abord un admin : un compte sans rôle admin ne peut pas recevoir ce droit.
        if (!(await db.adminGrant.findUnique({ where: { userId }, select: { userId: true } }))) {
            res.status(409).json({ error: 'target_not_admin' });
            return;
        }
        const grantedBy = actor(req) ?? deps.superAdminId();
        await db.privacyGrant.upsert({ where: { userId }, create: { userId, grantedBy }, update: {} });
        await logAdminAction(db, { actorId: grantedBy, action: 'referent.grant', subjectRef: `user:${userId}` }, deps.now());
        res.status(204).end();
    }));

    router.delete('/referents/:userId', requireSuperAdmin, wrap(async (req, res) => {
        const db = await deps.db();
        const userId = param(req, 'userId');
        await db.privacyGrant.deleteMany({ where: { userId } });
        await logAdminAction(db, { actorId: actor(req) ?? deps.superAdminId(), action: 'referent.revoke', subjectRef: `user:${userId}` }, deps.now());
        res.status(204).end();
    }));

    // ───── Purge manuelle (référent) ─────

    const ops = async (): Promise<PurgeOpsDeps> => ({ svc: await deps.svc(), tasks: await deps.tasks() });

    router.post('/purge/preview', requireReferent, wrap(async (req, res) => {
        const body = bodyOf(req);
        if (typeof body.dataTypeId !== 'string') {
            res.status(400).json({ error: 'dataTypeId' });
            return;
        }
        const orgId = typeof body.orgId === 'string' && body.orgId.length > 0 ? body.orgId : null;
        res.json(await previewPurge(await ops(), { dataTypeId: body.dataTypeId, orgId }, actor(req)!));
    }));

    router.post('/purge/execute', requireReferent, recentAuth, wrap(async (req, res) => {
        const body = bodyOf(req);
        res.json(await executePurge(await ops(), { previewToken: body.previewToken, reason: body.reason }, actor(req)!));
    }));

    // ───── Durées (référent) ─────

    router.get('/retention/:dataTypeId', requireReferent, wrap(async (req, res) => {
        res.json(await describeRetention(await deps.svc(), param(req, 'dataTypeId'), queryString(req, 'cursor')));
    }));

    router.get('/retention/:dataTypeId/orgs/:orgId', requireReferent, wrap(async (req, res) => {
        res.json(await describeOrgRetention(await deps.svc(), param(req, 'dataTypeId'), param(req, 'orgId')));
    }));

    const putRetention = (withOrg: boolean): RequestHandler => wrap(async (req, res) => {
        const body = bodyOf(req);
        res.json(await setRetention(await ops(), {
            dataTypeId: param(req, 'dataTypeId'),
            orgId: withOrg ? param(req, 'orgId') : null,
            days: body.days,
            reason: body.reason,
            previewToken: body.previewToken,
        }, actor(req)!));
    });
    router.put('/retention/:dataTypeId', requireReferent, recentAuth, putRetention(false));
    router.put('/retention/:dataTypeId/orgs/:orgId', requireReferent, recentAuth, putRetention(true));

    const deleteRetention = (withOrg: boolean): RequestHandler => wrap(async (req, res) => {
        res.json(await resetRetention(await ops(), { dataTypeId: param(req, 'dataTypeId'), orgId: withOrg ? param(req, 'orgId') : null, reason: bodyOf(req).reason, previewToken: bodyOf(req).previewToken }, actor(req)!));
    });
    router.delete('/retention/:dataTypeId', requireReferent, recentAuth, deleteRetention(false));
    router.delete('/retention/:dataTypeId/orgs/:orgId', requireReferent, recentAuth, deleteRetention(true));

    // ───── Étude de taille précise (référent, PC125) ─────

    router.post('/size-study', requireReferent, wrap(async (req, res) => {
        const study = await deps.study();
        const { id } = await startStudy(study, actor(req)!);
        deps.schedule(() => runStudy(study, id));
        res.status(202).json({ id, status: 'RUNNING' });
    }));

    router.get('/size-study', requireReferent, wrap(async (_req, res) => {
        res.json({ study: await studyProgress(await deps.db(), deps.now()) });
    }));

    router.post('/size-study/cancel', requireReferent, wrap(async (req, res) => {
        await cancelStudy({ db: await deps.db(), now: deps.now }, actor(req)!);
        res.status(202).json({ status: 'cancel_requested' });
    }));

    // ───── Demandes des personnes (référent) ─────

    router.get('/requests', requireReferent, wrap(async (req, res) => {
        res.json(await listRequests(await deps.db(), { status: queryString(req, 'status'), cursor: queryString(req, 'cursor') }, deps.now()));
    }));

    router.post('/requests', requireReferent, wrap(async (req, res) => {
        const body = bodyOf(req);
        res.status(201).json(await createRequestByAdmin(await deps.requests(), {
            type: body.type, channel: body.channel, subjectUserId: body.subjectUserId, subjectEmail: body.subjectEmail, receivedAt: body.receivedAt,
        }, actor(req)!));
    }));

    router.get('/requests/:id', requireReferent, wrap(async (req, res) => {
        res.json(await getRequest(await deps.db(), param(req, 'id'), deps.now()));
    }));

    router.patch('/requests/:id', requireReferent, wrap(async (req, res) => {
        const body = bodyOf(req);
        res.json(await updateRequest(await deps.requests(), param(req, 'id'), { status: body.status, statusCode: body.statusCode, extend: body.extend }, actor(req)!));
    }));

    router.post('/requests/:id/subject-access', requireReferent, recentAuth, wrap(async (req, res) => {
        res.json(await openSubjectFile(await deps.requests(), param(req, 'id'), bodyOf(req).reason, actor(req)!));
    }));

    router.get('/requests/:id/subject', requireReferent, wrap(async (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json(await readSubjectFile(await deps.requests(), param(req, 'id'), actor(req)!));
    }));

    router.post('/requests/:id/export', requireReferent, recentAuth, wrap(async (req, res) => {
        const exportDeps = await deps.exports();
        const requestDeps = await deps.requests();
        const { exportId } = await exportForRequest({ ...requestDeps, ...exportDeps }, param(req, 'id'), actor(req)!);
        deps.schedule(() => generateExport(exportDeps, exportId));
        res.status(202).json({ status: 'pending' });
    }));

    router.post('/requests/:id/erase', requireReferent, recentAuth, wrap(async (req, res) => {
        const body = bodyOf(req);
        const outcome = await eraseForRequest(await deps.erase(), param(req, 'id'), { reason: body.reason, confirmPhrase: body.confirmPhrase }, actor(req)!);
        res.status(outcome.status === 'erased' ? 200 : 202).json(outcome);
    }));

    return router;
}

export default createAdminPrivacyRouter(defaultPrivacyRouteDeps());
