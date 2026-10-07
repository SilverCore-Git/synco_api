import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import { toolRegistry, getToolSpec } from '@/services/ai/toolRegistry.js';
import getPermission from '@/utils/getPermission.js';
import { startTurn, resumeTurn, type TurnContext } from '@/services/ai/aiTurnRunner.js';
import { loadOrCreateSession, getOwnedSession, makePersistence } from '@/services/aiChatSessionsService.js';
import { createOpenAiAdapter } from '@/services/ai/providerAdapters/openai.js';
import { createMistralAdapter } from '@/services/ai/providerAdapters/mistral.js';
import { createGeminiAdapter } from '@/services/ai/providerAdapters/gemini.js';
import type { ProviderAdapter } from '@/services/ai/providerAdapters/types.js';

// Mounted at /api/orgs/:orgId/ai (mergeParams to read :orgId)
const router = Router({ mergeParams: true });

// Contrairement à aiSessions.ts (checkOrgMember) et /tools/:name/execute
// (getPermission), ce routeur n'avait aucun garde d'appartenance : n'importe
// quel compte authentifié connaissant un orgId pouvait démarrer une session
// IA facturée sur la clé API de CETTE organisation et faire exécuter des
// outils serveur (list_members, list_spaces, list_threads) sans en être
// membre (audit QI4).
router.use(async (req: Request, res: Response, next) => {
    const perm = await getPermission(req.user!.sub, { orgId: String(req.params.orgId) });
    if (!perm) {
        res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });
        return;
    }
    next();
});

// Providers dont la boucle d'agent tourne côté serveur. Ollama/custom/local restent pilotés par
// le navigateur — cf. plan de refonte, décision validée avec l'utilisateur.
const SERVER_ORCHESTRATED_PROVIDERS = new Set(['openai', 'mistral', 'gemini']);

function getAdapterForProvider(provider: string): ProviderAdapter | null {
    if (provider === 'openai') return createOpenAiAdapter();
    if (provider === 'mistral') return createMistralAdapter();
    if (provider === 'gemini') return createGeminiAdapter();
    return null;
}

type OrgAiConfigResult =
    | { error: string; status: number }
    | { aiConfig: { provider: string; modelId: string; endpointUrl?: string; reasoningEffort?: 'low' | 'medium' | 'high' }; apiKey: string };

async function loadOrgAiConfig(orgId: string): Promise<OrgAiConfigResult> {
    const org = await prisma.organization.findUnique({
        where: { id: orgId },
        select: { features: true, activeModules: true, aiApiKey: true },
    });
    if (!org) return { error: 'Organisation introuvable', status: 404 };

    const features = (org.features as string[]) || [];
    if (!features.includes('ai')) {
        return { error: "Le module Synco AI n'est pas inclus dans l'abonnement de cette organisation.", status: 403 };
    }

    const activeModules = (org.activeModules as any) || {};
    if (activeModules.ai !== true) {
        return { error: "Le module Synco AI n'est pas activé pour cette organisation.", status: 403 };
    }

    const aiConfig = activeModules.aiConfig || { provider: 'local' };
    if (!SERVER_ORCHESTRATED_PROVIDERS.has(aiConfig.provider)) {
        return {
            error: `Le provider "${aiConfig.provider}" n'utilise pas cette route (boucle d'agent côté navigateur).`,
            status: 400,
        };
    }

    if (!org.aiApiKey) {
        return { error: 'La clé API du provider IA est manquante pour cette organisation.', status: 400 };
    }

    return { aiConfig, apiKey: org.aiApiKey };
}

function writeSseHeaders(res: Response) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
}

async function pumpToSse(res: Response, gen: AsyncGenerator<any>) {
    try {
        for await (const event of gen) {
            res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
    } catch (e: any) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: e?.message || 'Erreur interne.' })}\n\n`);
    } finally {
        res.end();
    }
}

const startTurnSchema = z.object({
    sessionId: z.string().optional(),
    message: z.string().min(1),
});

// POST /api/orgs/:orgId/ai/chat — démarre ou continue une conversation
router.post('/chat', async (req: Request, res: Response): Promise<void> => {
    try {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const parsed = startTurnSchema.parse(req.body);

        const config = await loadOrgAiConfig(orgId);
        if ('error' in config) {
            res.status(config.status).json({ error: config.error });
            return;
        }

        const sessionResult = await loadOrCreateSession(userId, orgId, parsed.sessionId);
        if (!sessionResult.ok) {
            res.status(sessionResult.status).json({ error: sessionResult.error });
            return;
        }
        const session = sessionResult.data;

        const adapter = getAdapterForProvider(config.aiConfig.provider)!;
        const ctx: TurnContext = {
            orgId, userId, sessionId: session.id,
            apiKey: config.apiKey, modelId: config.aiConfig.modelId, adapter,
            reasoningEffort: config.aiConfig.reasoningEffort,
        };

        writeSseHeaders(res);
        res.write(`data: ${JSON.stringify({ type: 'session', sessionId: session.id })}\n\n`);

        const gen = startTurn(ctx, makePersistence(session.id), session.messages, parsed.message);
        await pumpToSse(res, gen);
    } catch (error: any) {
        console.error('[aiChat] /chat error:', error);
        if (!res.headersSent) res.status(500).json({ error: 'Erreur serveur.' });
        else res.end();
    }
});

const toolResultSchema = z.object({
    accepted: z.boolean().optional(),
    clientResult: z.any().optional(),
});

// POST /api/orgs/:orgId/ai/chat/:sessionId/tool-result — reprend après confirmation/exécution client
router.post('/chat/:sessionId/tool-result', async (req: Request, res: Response): Promise<void> => {
    try {
        const orgId = String(req.params.orgId);
        const sessionId = String(req.params.sessionId);
        const userId = req.user!.sub;
        const decision = toolResultSchema.parse(req.body);

        const config = await loadOrgAiConfig(orgId);
        if ('error' in config) {
            res.status(config.status).json({ error: config.error });
            return;
        }

        const sessionResult = await getOwnedSession(userId, orgId, sessionId);
        if (!sessionResult.ok) {
            res.status(sessionResult.status).json({ error: sessionResult.error });
            return;
        }
        const session = sessionResult.data;

        if (session.status === 'idle' || !session.pendingToolCall) {
            res.status(409).json({ error: "Cette session n'attend pas de résultat de tool." });
            return;
        }

        const adapter = getAdapterForProvider(config.aiConfig.provider)!;
        const ctx: TurnContext = {
            orgId, userId, sessionId: session.id,
            apiKey: config.apiKey, modelId: config.aiConfig.modelId, adapter,
            reasoningEffort: config.aiConfig.reasoningEffort,
        };

        writeSseHeaders(res);

        const gen = resumeTurn(ctx, makePersistence(session.id), session.messages, session.pendingToolCall, decision);
        await pumpToSse(res, gen);
    } catch (error: any) {
        console.error('[aiChat] /tool-result error:', error);
        if (!res.headersSent) res.status(500).json({ error: 'Erreur serveur.' });
        else res.end();
    }
});

// GET /api/orgs/:orgId/ai/tools — manifeste des tools (source unique, utilisé aussi par les modes pilotés client)
router.get('/tools', async (_req: Request, res: Response): Promise<void> => {
    res.json(toolRegistry.map(({ name, description, category, mutating, interactive, parameters }) => ({
        name,
        description,
        category,
        mutating,
        interactive: !!interactive,
        parameters: z.toJSONSchema(parameters as any),
    })));
});

async function checkAiModuleEnabled(orgId: string): Promise<{ error: string; status: number } | null> {
    const org = await prisma.organization.findUnique({
        where: { id: orgId },
        select: { features: true, activeModules: true },
    });
    if (!org) return { error: 'Organisation introuvable', status: 404 };

    const features = (org.features as string[]) || [];
    if (!features.includes('ai')) {
        return { error: "Le module Synco AI n'est pas inclus dans l'abonnement de cette organisation.", status: 403 };
    }

    const activeModules = (org.activeModules as any) || {};
    if (activeModules.ai !== true) {
        return { error: "Le module Synco AI n'est pas activé pour cette organisation.", status: 403 };
    }

    return null;
}

const executeToolSchema = z.object({
    args: z.any().optional(),
});

// POST /api/orgs/:orgId/ai/tools/:name/execute — exécute un tool 'server' pour un appelant externe
// (ex: la passerelle Synco AI Gateway auto-hébergée, qui n'a pas d'accès direct à la base et délègue
// toute la logique métier/permissions ici, exactement comme le fait AiTurnRunner en interne).
router.post('/tools/:name/execute', async (req: Request, res: Response): Promise<void> => {
    try {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const name = String(req.params.name);
        const { args } = executeToolSchema.parse(req.body);

        const moduleError = await checkAiModuleEnabled(orgId);
        if (moduleError) {
            res.status(moduleError.status).json({ error: moduleError.error });
            return;
        }

        const perm = await getPermission(userId, { orgId });
        if (!perm) {
            res.status(403).json({ error: 'Accès refusé.' });
            return;
        }

        const spec = getToolSpec(name);
        if (!spec || spec.category !== 'server' || !spec.execute) {
            res.status(400).json({ error: `Outil "${name}" introuvable ou non exécutable côté serveur.` });
            return;
        }

        const result = await spec.execute({ orgId, userId, args: args || {} });
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }
        res.json({ data: result.data });
    } catch (error: any) {
        console.error('[aiChat] /tools/:name/execute error:', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

export default router;
