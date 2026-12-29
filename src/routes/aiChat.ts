import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import { toolRegistry, getToolSpec } from '@/services/ai/toolRegistry.js';
import getPermission from '@/utils/getPermission.js';
import { startTurn, resumeTurn, type TurnContext } from '@/services/ai/aiTurnRunner.js';
import { loadOrCreateSession, getOwnedSession, makePersistence } from '@/services/aiChatSessionsService.js';
import { serverRegimeRefusal } from '@/services/aiRuntime/conversationState.js';
import { buildVersionedManifest, isToolDomain } from '@/services/ai/toolManifest.js';
import type { ToolDomain } from '@/services/ai/toolSpec.js';
import { createOpenAiResponsesAdapter } from '@/services/ai/providerAdapters/openaiResponses.js';
import { createMistralAdapter } from '@/services/ai/providerAdapters/mistral.js';
import { createGeminiAdapter } from '@/services/ai/providerAdapters/gemini.js';
import { createAnthropicAdapter } from '@/services/ai/providerAdapters/anthropic.js';
import type { ProviderAdapter } from '@/services/ai/providerAdapters/types.js';
import { PERSONAL_PREFIX, PersonalProviderError, personalEntry, personalIdOf, resolveUsable } from '@/services/ai/personalProviders.js';

const MODEL_NOT_ALLOWED = "Ce modèle n'est pas (ou plus) autorisé pour ce fournisseur. Choisissez-en un autre dans la liste.";
import { memoryContextSchema, type MemoryLine } from '@/services/ai/memory/memoryInject.js';
import { memoryUsable } from '@/services/ai/memory/memoryService.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { createAiWebRouter } from './aiWeb.js';
import { createAiTranscriptionRouter } from './aiTranscription.js';
import { createAiProviderAccountRouter } from './aiProviderAccount.js';
import { apiWebToolsFor } from '@/services/ai/web/apiWebTools.js';
import { isAccountProvider, observeProviderResponse, recordProviderUsage } from '@/services/ai/providerAccount.js';
import {
    SERVER_ORCHESTRATED_PROVIDERS, getProviderApiKey, resolveModel, resolveProvider,
    type AiProviderId, type ReasoningEffort,
} from '@/services/ai/orgAiConfig.js';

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

function getAdapterForProvider(provider: string): ProviderAdapter | null {
    if (provider === 'openai') return createOpenAiResponsesAdapter();
    if (provider === 'mistral') return createMistralAdapter();
    if (provider === 'gemini') return createGeminiAdapter();
    if (provider === 'anthropic') return createAnthropicAdapter();
    return null;
}

type OrgAiConfigResult =
    | { error: string; status: number }
    | { provider: AiProviderId; modelId: string; reasoningEffort: ReasoningEffort; apiKey: string; personal?: boolean };

/**
 * Compte du fournisseur de l'org (`providerAccount.ts`) : limites relevées sur chaque réponse et jetons ajoutés au
 * compteur du mois. Jamais pour un fournisseur personnel de membre : sa clé et sa facture ne sont pas celles de l'org.
 */
function accountHooks(orgId: string, config: { provider: AiProviderId; apiKey: string; personal?: boolean }): Pick<TurnContext, 'onProviderResponse' | 'onUsage'> {
    const provider = config.provider;
    if (config.personal || !isAccountProvider(provider)) return {};
    return {
        onProviderResponse: (headers) => observeProviderResponse(orgId, provider, config.apiKey, headers),
        onUsage: (usage) => { void recordProviderUsage(prisma, orgId, provider, usage); },
    };
}

// `requestedProvider`/`requestedEffort` viennent du choix de l'utilisateur dans l'interface : ils ne
// servent qu'à sélectionner parmi les providers que l'org a activés, jamais à en introduire un.
async function loadOrgAiConfig(orgId: string, requestedProvider?: unknown, requestedEffort?: unknown, userId?: string, requestedModel?: unknown): Promise<OrgAiConfigResult> {
    const org = await prisma.organization.findUnique({
        where: { id: orgId },
        select: { features: true, activeModules: true, aiApiKey: true, aiProviderKeys: true },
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

    // Fournisseur personnel du membre (15 §12.5) : `personal:<id>`, types cloud seulement, URL fixe du fournisseur,
    // jamais une adresse du membre. Politique, type permis, ligne non bloquée/retirée du demandeur : relus à CHAQUE appel
    // (un blocage arrête un tour en cours à l'appel suivant au fournisseur).
    const personalId = personalIdOf(requestedProvider);
    if (personalId) {
        if (!userId) return { error: 'forbidden', status: 403 };
        try {
            const usable = await resolveUsable(prisma, orgId, userId, personalId, new Date());
            const effort = resolveProvider(activeModules.aiConfig, undefined, requestedEffort);
            const modelId = resolveModel(personalEntry(usable.config), requestedModel);
            if (!modelId) return { error: MODEL_NOT_ALLOWED, status: 400 };
            return {
                provider: usable.kind as AiProviderId, modelId,
                reasoningEffort: effort.ok ? effort.reasoningEffort : 'medium', apiKey: usable.apiKey, personal: true,
            };
        } catch (e) {
            if (e instanceof PersonalProviderError) return { error: e.code, status: e.status };
            throw e;
        }
    }

    const resolved = resolveProvider(activeModules.aiConfig, requestedProvider, requestedEffort);
    if (!resolved.ok) return { error: resolved.error, status: resolved.status };

    if (!SERVER_ORCHESTRATED_PROVIDERS.has(resolved.provider)) {
        return {
            error: `Le provider "${resolved.provider}" n'utilise pas cette route (boucle d'agent côté navigateur).`,
            status: 400,
        };
    }

    const apiKey = getProviderApiKey(
        { activeModulesAiConfig: activeModules.aiConfig, aiApiKey: org.aiApiKey, aiProviderKeys: org.aiProviderKeys },
        resolved.provider,
    );
    if (!apiKey) {
        return { error: 'La clé API du provider IA est manquante pour cette organisation.', status: 400 };
    }
    if (!resolved.entry.modelId) {
        return { error: "Aucun modèle n'est configuré pour ce provider IA.", status: 400 };
    }
    const modelId = resolveModel(resolved.entry, requestedModel);
    if (!modelId) return { error: MODEL_NOT_ALLOWED, status: 400 };

    return { provider: resolved.provider, modelId, reasoningEffort: resolved.reasoningEffort, apiKey };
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

// `provider` : un identifiant de l'org (≤ 32) ou `personal:<id>` (15 §12.5 ; id ≤ 200).
const choiceSchema = {
    provider: z.string().max(PERSONAL_PREFIX.length + 200).optional(),
    reasoningEffort: z.string().max(16).optional(),
    /** Modèle choisi par le membre, parmi ceux que l'admin (ou le membre, pour un fournisseur personnel) a ajoutés. */
    modelId: z.string().max(200).optional(),
};

// `memoryContext` (15 §4.4) : souvenirs choisis par l'appareil pour CE tour, injectés dans le prompt système, jamais persistés.
const memoryField = { memoryContext: memoryContextSchema.optional() };

export const startTurnSchema = z.object({
    sessionId: z.string().optional(),
    message: z.string().min(1),
    ...choiceSchema,
    ...memoryField,
});

/** Souvenirs retenus pour le tour : rien si la politique `agent_memory` est fermée ou l'interrupteur du compte éteint. */
export async function memoryForServerTurn(
    orgId: string,
    userId: string,
    lines: readonly MemoryLine[] | undefined,
    deps: ConversationDeps = defaultConversationDeps,
): Promise<readonly MemoryLine[]> {
    if (!lines?.length) return [];
    return (await memoryUsable(await makeCtx(deps), orgId, userId)) ? lines : [];
}

/** `propose_memory` offert au modèle : politique `agent_memory` ouverte ET interrupteur du compte allumé (PC160). */
export async function memoryOfferedForServerTurn(orgId: string, userId: string, deps: ConversationDeps = defaultConversationDeps): Promise<boolean> {
    return memoryUsable(await makeCtx(deps), orgId, userId);
}

// POST /api/orgs/:orgId/ai/chat — démarre ou continue une conversation
router.post('/chat', async (req: Request, res: Response): Promise<void> => {
    try {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const parsed = startTurnSchema.parse(req.body);

        const config = await loadOrgAiConfig(orgId, parsed.provider, parsed.reasoningEffort, userId, parsed.modelId);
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

        // Refonte Synco AI : une conversation pilotée par le runtime (ou passée par lui,
        // conv-gcm1-v1) n'est jamais reprise par le régime server (D7, docs/plan/03 §6.3).
        if (serverRegimeRefusal(session)) {
            res.status(409).json({ error: 'runtime_owned' });
            return;
        }

        // Une conversation chiffrée de bout en bout (passerelle) ne peut pas être poursuivie en
        // clair par un provider cloud : l'utilisateur doit en démarrer une nouvelle.
        if (session.encryptionScheme) {
            res.status(409).json({ error: 'Cette conversation est chiffrée : démarrez une nouvelle conversation pour utiliser ce fournisseur.' });
            return;
        }

        const adapter = getAdapterForProvider(config.provider)!;
        const ctx: TurnContext = {
            orgId, userId, sessionId: session.id,
            apiKey: config.apiKey, modelId: config.modelId, adapter,
            reasoningEffort: config.reasoningEffort,
            memory: await memoryForServerTurn(orgId, userId, parsed.memoryContext),
            memoryOffered: await memoryOfferedForServerTurn(orgId, userId),
            webTools: await apiWebToolsFor(orgId, userId),
            ...accountHooks(orgId, config),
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
    ...choiceSchema,
    ...memoryField,
});

// POST /api/orgs/:orgId/ai/chat/:sessionId/tool-result — reprend après confirmation/exécution client
router.post('/chat/:sessionId/tool-result', async (req: Request, res: Response): Promise<void> => {
    try {
        const orgId = String(req.params.orgId);
        const sessionId = String(req.params.sessionId);
        const userId = req.user!.sub;
        const decision = toolResultSchema.parse(req.body);

        const config = await loadOrgAiConfig(orgId, decision.provider, decision.reasoningEffort, userId, decision.modelId);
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

        if (serverRegimeRefusal(session)) {
            res.status(409).json({ error: 'runtime_owned' });
            return;
        }

        if (session.status === 'idle' || !session.pendingToolCall) {
            res.status(409).json({ error: "Cette session n'attend pas de résultat de tool." });
            return;
        }

        const adapter = getAdapterForProvider(config.provider)!;
        const ctx: TurnContext = {
            orgId, userId, sessionId: session.id,
            apiKey: config.apiKey, modelId: config.modelId, adapter,
            reasoningEffort: config.reasoningEffort,
            memory: await memoryForServerTurn(orgId, userId, decision.memoryContext),
            memoryOffered: await memoryOfferedForServerTurn(orgId, userId),
            webTools: await apiWebToolsFor(orgId, userId),
            ...accountHooks(orgId, config),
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
// Rend `{ version, tools }` (version = SHA-256 du manifeste complet canonique). `?domain=` et `?core=1` allègent
// la réponse pour les clients légers ; la version reste celle du manifeste complet.
router.get('/tools', async (req: Request, res: Response): Promise<void> => {
    const domain = req.query.domain;
    if (domain !== undefined && !isToolDomain(domain)) {
        res.status(400).json({ error: 'Domaine inconnu.' });
        return;
    }
    const core = req.query.core;
    res.json(buildVersionedManifest(toolRegistry, {
        domain: domain as ToolDomain | undefined,
        core: core === '1' || core === 'true',
        // Outils web du chemin de l'API, pour qui y a droit (la version change avec : l'appareil recharge).
        webTools: await apiWebToolsFor(String(req.params.orgId), req.user!.sub),
    }));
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

// Recherche web par l'API, sans runtime (aiWeb.ts) : derrière le contrôle d'appartenance ci-dessus.
router.use('/web', createAiWebRouter({ checkAiModule: (orgId) => checkAiModuleEnabled(orgId) }));
// Compte des fournisseurs IA de l'org (aiProviderAccount.ts) : consommation mesurée par Synco et limites relevées.
router.use('/provider-account', createAiProviderAccountRouter());
// Transcription par un fournisseur cloud de l'org (aiTranscription.ts) : relais sans stockage, derrière le même contrôle.
router.use('/transcription', createAiTranscriptionRouter());

export default router;
