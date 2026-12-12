import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import {
    PersonalProviderError,
    adminList,
    block,
    create,
    listMine,
    remove,
    secret,
    storedCloudKey,
    unblock,
    update,
} from '@/services/ai/personalProviders.js';
import { isPlausibleKey, isTestableKind, testProviderKey } from '@/services/ai/providerKeyTest.js';
import { listProviderModels } from '@/services/ai/providerModels.js';
import { createKeyTestQuota, type KeyTestQuota } from '@/services/ai/keyTestQuota.js';
import { allowedPersonalKinds, getProviderApiKey, normalizeAiConfig } from '@/services/ai/orgAiConfig.js';
import { isFeatureAllowed, readOrgAiConfig } from '@/services/aiRuntime/featurePolicy.js';
import type { PermissionResult } from '@/utils/getPermission.js';

/**
 * Fournisseurs IA personnels (synco_ai_runtime/docs/plan/15 §12, 07 §13, PC138, PC143 à PC145).
 *
 * Monté sur `/api/orgs/:orgId/ai/personal-providers` (aiRuntimeMounts.ts, après le garde d'appartenance d'aiChat.ts).
 *
 *   GET    /                    membre   ses lignes, sans clé : { providers: [{ id, kind, label, config, hasApiKey, state, … }] }
 *   POST   /                    membre   { kind, label, config, apiKey?, warningVersion } → 201
 *   GET    /admin               admin    ?cursor&memberId&kind → { items, next } (50 par page, jamais la clé, aucune date d'usage)
 *   POST   /:id/block|unblock   admin    204 ; journal provider_blocked / provider_unblocked ; clé effacée au blocage (PC145)
 *   POST   /test-key            membre   { kind, apiKey } → { ok, code } : GET fixe chez le fournisseur (jamais une URL du client), rien de stocké, clé jamais renvoyée ;
 *                                 exige la politique personal_ai_providers ET le type permis (ou admin IA) ; 30/jour/membre, 300/jour/org (en mémoire)
 *   POST   /models              membre   { kind, apiKey | providerId | orgKey: true } → { ok, code, models } : modèles de la clé collée, de la clé
 *                                 enregistrée d'un de SES fournisseurs, ou (admin IA) de la clé de l'org ; mêmes gardes et quota que /test-key
 *   GET    /:id/secret          membre   `custom` seulement, Cache-Control: no-store ; refus si bloqué ou retiré
 *   PATCH  /:id, DELETE /:id    membre   propriétaire de la ligne
 *
 * Admin = propriétaire de l'org ou `ORG_AI`. `/admin` est déclaré avant `/:id` : le segment fixe prime.
 */

const isAdmin = (perm: PermissionResult | null): boolean => !!perm && (perm.isOwner || perm.permissions['ORG_AI'] === true);

const ID = /^[A-Za-z0-9_:.@+-]{1,200}$/;
const createBody = z.object({
    kind: z.string().max(20),
    label: z.string().max(200),
    config: z.record(z.string(), z.unknown()),
    apiKey: z.string().max(4096).nullable().optional(),
    warningVersion: z.number().int(),
}).strict();
const patchBody = z.object({
    label: z.string().max(200).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    apiKey: z.string().max(4096).nullable().optional(),
    warningVersion: z.number().int().optional(),
}).strict();
const adminQuery = z.object({
    cursor: z.string().regex(ID).optional(),
    memberId: z.string().regex(ID).optional(),
    /** Une ligne précise (l'appareil nomme le propriétaire d'un fournisseur à débloquer, 15 §13.3, relecture I4). */
    id: z.string().regex(ID).optional(),
    kind: z.enum(['openai', 'mistral', 'gemini', 'anthropic', 'custom', 'gateway']).optional(),
}).refine((q) => !(q.id && q.cursor), { message: 'id_with_cursor' }); // `id` + `cursor` : le curseur écraserait le filtre

const testKeyBody = z.object({ kind: z.string().max(20), apiKey: z.string().max(4096) }).strict();
const modelsBody = z.object({
    kind: z.string().max(20),
    apiKey: z.string().max(4096).optional(),
    providerId: z.string().regex(ID).optional(),
    orgKey: z.literal(true).optional(),
}).strict().refine((b) => [b.apiKey, b.providerId, b.orgKey].filter((v) => v !== undefined).length === 1, { message: 'one_key_source' });

const flat = (query: Request['query']): Record<string, unknown> =>
    Object.fromEntries(Object.entries(query).map(([k, v]) => [k, typeof v === 'string' ? v : v === undefined ? undefined : null]));

/** Informe le membre en direct (état de sa ligne) ; ne lève jamais. */
async function emitState(userId: string, payload: { orgId: string; id: string; state: 'blocked' | 'active' }): Promise<void> {
    try {
        const { io } = await import('@/websocket/ws.js');
        io.to(`user:${userId}`).emit('ai:personal-provider-state', payload);
    } catch (error) {
        console.error('[aiPersonalProviders] état non émis:', errorTag(error));
    }
}

export function createAiPersonalProvidersRouter(
    deps: ConversationDeps = defaultConversationDeps,
    notify: typeof emitState = emitState,
    testKey: typeof testProviderKey = testProviderKey,
    quota: KeyTestQuota = createKeyTestQuota(),
    listModels: typeof listProviderModels = listProviderModels,
): Router {
    const router = Router({ mergeParams: true });
    // Chaque test est un appel sortant : plafonné par membre.
    const testLimiter = rateLimit({
        windowMs: 60 * 1000,
        max: 10,
        keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
        message: { error: 'rate_limited' },
        standardHeaders: true,
        legacyHeaders: false,
    });
    const orgOf = (req: Request): string => String(req.params.orgId);
    const userOf = (req: Request): string => req.user!.sub;

    const fail = (res: Response, route: string, error: unknown): void => {
        if (error instanceof PersonalProviderError) {
            res.status(error.status).json({ error: error.code });
            return;
        }
        console.error(`[aiPersonalProviders] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };

    /** Membre de l'org (le routeur d'IA l'exige déjà ; relu ici pour ne pas dépendre de l'ordre de montage). */
    const member = async (req: Request, res: Response): Promise<PermissionResult | null> => {
        const perm = await deps.getPermission(userOf(req), { orgId: orgOf(req) });
        if (!perm) res.status(403).json({ error: 'forbidden' });
        return perm;
    };
    const admin = async (req: Request, res: Response): Promise<boolean> => {
        const perm = await member(req, res);
        if (!perm) return false;
        if (!isAdmin(perm)) {
            res.status(403).json({ error: 'forbidden' });
            return false;
        }
        return true;
    };

    router.get('/', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            res.json({ providers: await listMine(await deps.db(), orgOf(req), userOf(req)) });
        } catch (error) {
            fail(res, 'GET /', error);
        }
    });

    router.post('/', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const body = createBody.safeParse(req.body);
            if (!body.success) return void res.status(400).json({ error: 'invalid_body' });
            const view = await create(await deps.db(), orgOf(req), userOf(req), body.data, deps.now());
            res.status(201).json(view);
        } catch (error) {
            fail(res, 'POST /', error);
        }
    });

    router.post('/test-key', testLimiter, async (req, res) => {
        try {
            const perm = await member(req, res);
            if (!perm) return;
            const body = testKeyBody.safeParse(req.body);
            if (!body.success || !isTestableKind(body.data.kind) || !isPlausibleKey(body.data.apiKey)) {
                return void res.status(400).json({ error: 'invalid_body' });
            }
            // Un test est un appel sortant avec la clé de l'appelant : même autorisation que l'ajout du fournisseur
            // (politique accordée ET type permis), ou administrateur de l'IA de l'org (test d'une clé d'org).
            if (!isAdmin(perm)) {
                const db = await deps.db();
                const now = deps.now();
                const policy = await isFeatureAllowed(db, orgOf(req), userOf(req), 'personal_ai_providers', now);
                const kinds: readonly string[] = allowedPersonalKinds(normalizeAiConfig(await readOrgAiConfig(db, orgOf(req))));
                if (!policy.allowed) return void res.status(403).json({ error: 'feature_not_allowed' });
                if (!kinds.includes(body.data.kind)) return void res.status(403).json({ error: 'personal_provider_kind' });
            }
            if (!quota.take(orgOf(req), userOf(req), deps.now())) return void res.status(429).json({ error: 'rate_limited' });
            const result = await testKey(body.data.kind, body.data.apiKey);
            res.setHeader('Cache-Control', 'no-store');
            res.json({ ok: result.ok, code: result.code });
        } catch (error) {
            fail(res, 'POST /test-key', error);
        }
    });

    router.post('/models', testLimiter, async (req, res) => {
        try {
            const perm = await member(req, res);
            if (!perm) return;
            const body = modelsBody.safeParse(req.body);
            if (!body.success || !isTestableKind(body.data.kind)) return void res.status(400).json({ error: 'invalid_body' });
            const { kind } = body.data;
            const db = await deps.db();
            const now = deps.now();
            let apiKey: string | null | undefined;
            if (body.data.orgKey) {
                if (!isAdmin(perm)) return void res.status(403).json({ error: 'forbidden' });
                const org = await db.organization.findUnique({
                    where: { id: orgOf(req) },
                    select: { activeModules: true, aiApiKey: true, aiProviderKeys: true },
                });
                const modules = org?.activeModules;
                const aiConfig = modules && typeof modules === 'object' && !Array.isArray(modules) ? (modules as Record<string, unknown>).aiConfig : undefined;
                apiKey = org ? getProviderApiKey({ activeModulesAiConfig: aiConfig, aiApiKey: org.aiApiKey, aiProviderKeys: org.aiProviderKeys }, kind) : undefined;
            } else if (body.data.providerId) {
                const stored = await storedCloudKey(db, orgOf(req), userOf(req), body.data.providerId, now);
                if (stored.kind !== kind) return void res.status(400).json({ error: 'invalid_body' });
                apiKey = stored.apiKey;
            } else {
                apiKey = body.data.apiKey;
                // Clé collée : même autorisation que /test-key (politique accordée ET type permis), ou admin IA.
                if (!isAdmin(perm)) {
                    const policy = await isFeatureAllowed(db, orgOf(req), userOf(req), 'personal_ai_providers', now);
                    const kinds: readonly string[] = allowedPersonalKinds(normalizeAiConfig(await readOrgAiConfig(db, orgOf(req))));
                    if (!policy.allowed) return void res.status(403).json({ error: 'feature_not_allowed' });
                    if (!kinds.includes(kind)) return void res.status(403).json({ error: 'personal_provider_kind' });
                }
            }
            if (!isPlausibleKey(apiKey)) return void res.status(400).json({ error: 'missing_key' });
            if (!quota.take(orgOf(req), userOf(req), now)) return void res.status(429).json({ error: 'rate_limited' });
            const result = await listModels(kind, apiKey);
            res.setHeader('Cache-Control', 'no-store');
            res.json({ ok: result.ok, code: result.code, models: result.models });
        } catch (error) {
            fail(res, 'POST /models', error);
        }
    });

    router.get('/admin', async (req, res) => {
        try {
            if (!(await admin(req, res))) return;
            const query = adminQuery.safeParse(flat(req.query));
            if (!query.success) return void res.status(400).json({ error: 'invalid_body' });
            res.json(await adminList(await deps.db(), orgOf(req), query.data));
        } catch (error) {
            fail(res, 'GET /admin', error);
        }
    });

    router.get('/:id/secret', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const id = String(req.params.id);
            if (!ID.test(id)) return void res.status(404).json({ error: 'not_found' });
            const r = await secret(await deps.db(), orgOf(req), userOf(req), id, deps.now());
            res.setHeader('Cache-Control', 'no-store');
            res.json(r);
        } catch (error) {
            fail(res, 'GET /:id/secret', error);
        }
    });

    router.patch('/:id', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const id = String(req.params.id);
            if (!ID.test(id)) return void res.status(404).json({ error: 'not_found' });
            const body = patchBody.safeParse(req.body);
            if (!body.success) return void res.status(400).json({ error: 'invalid_body' });
            res.json(await update(await deps.db(), orgOf(req), userOf(req), id, body.data, deps.now()));
        } catch (error) {
            fail(res, 'PATCH /:id', error);
        }
    });

    router.delete('/:id', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const id = String(req.params.id);
            if (!ID.test(id)) return void res.status(404).json({ error: 'not_found' });
            await remove(await deps.db(), orgOf(req), userOf(req), id);
            res.status(204).end();
        } catch (error) {
            fail(res, 'DELETE /:id', error);
        }
    });

    router.post('/:id/block', async (req, res) => {
        try {
            if (!(await admin(req, res))) return;
            const id = String(req.params.id);
            if (!ID.test(id)) return void res.status(404).json({ error: 'not_found' });
            const memberId = await block(await deps.db(), orgOf(req), id, userOf(req), deps.now());
            await notify(memberId, { orgId: orgOf(req), id, state: 'blocked' });
            res.status(204).end();
        } catch (error) {
            fail(res, 'POST /:id/block', error);
        }
    });

    router.post('/:id/unblock', async (req, res) => {
        try {
            if (!(await admin(req, res))) return;
            const id = String(req.params.id);
            if (!ID.test(id)) return void res.status(404).json({ error: 'not_found' });
            const memberId = await unblock(await deps.db(), orgOf(req), id, userOf(req));
            await notify(memberId, { orgId: orgOf(req), id, state: 'active' });
            res.status(204).end();
        } catch (error) {
            fail(res, 'POST /:id/unblock', error);
        }
    });

    return router;
}

export default createAiPersonalProvidersRouter();
