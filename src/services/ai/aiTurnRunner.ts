import { z } from 'zod';
import { toolRegistry, getToolSpec } from './toolRegistry.js';
import { messagesForModel } from './untrusted.js';
import { shouldAutoExecute } from './toolSpec.js';
import { assemblePrompt } from '@/ai/prompt/assemble.js';
import type { ProviderAdapter, UsageInfo } from './providerAdapters/types.js';
import type { StoredMessage, WireEvent, PendingToolCall } from './types.js';
import { isRuntimeOnlyTool, offeredOffRuntime } from './toolManifest.js';
import { countAttachments, type AttachmentCounts } from './attachmentCounts.js';
import { PROPOSE_MEMORY } from './tools/agent.js';
import { renderMemoryBlock, type MemoryLine } from './memory/memoryInject.js';

function newId(prefix: string) {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function safeJsonParse(text: string): any {
    try {
        return JSON.parse(text);
    } catch {
        return {};
    }
}

/**
 * Prompt du régime `server` : source unique `src/ai/prompt` (15 §5), manifeste complet donc aucun outil à la demande.
 * Les souvenirs du tour (15 §4.4, `memoryContext`) suivent les blocs, comme donnée (`memoryInject.ts`) : ils ne vivent
 * QUE dans la requête au fournisseur, jamais dans la transcription persistée.
 */
export const serverSystemPrompt = (effort: 'low' | 'medium' | 'high' = 'medium', memory: readonly MemoryLine[] = [], memoryOffered = false, counts: AttachmentCounts = { resources: 0, dmExcerpts: 0 }, hasDeferredTools = false): string => {
    const head = assemblePrompt({
        role: 'parent',
        regime: 'server',
        toolFormat: 'native',
        mode: null,
        effort,
        profile: null,
        hasDeferredTools,
        subagentsAllowed: false,
        resources: counts.resources,
        dmExcerpts: counts.dmExcerpts,
        memoriesInjected: memory.length,
        memoryOffered,
    });
    const block = renderMemoryBlock(memory);
    return block ? `${head}\n\n${block}` : head;
};

// Mode navigateur (fournisseurs pilotés par le serveur) : jamais d'outil propre au runtime, sauf les outils web du
// chemin de l'API, retirés du catalogue de chaque tour pour qui n'y a pas droit (`TurnContext.webTools`).
const WEB_TOOLS = toolRegistry.filter((t) => t.domain === 'web').map((t) => t.name);
const toolManifest = toolRegistry.filter((t) => offeredOffRuntime(t, WEB_TOOLS)).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: z.toJSONSchema(t.parameters as any),
}));

/**
 * Plafond d'outils par requête : OpenAI refuse au-delà de 128 (`array_above_max_length`) ; marge gardée pour les
 * fournisseurs au même format. Le catalogue en compte plus : comme sur le runtime, seuls les outils `core` sont
 * offerts d'emblée, avec `find_tools` pour découvrir les autres (bloc « outils à la demande » du prompt).
 */
export const MAX_OFFERED_TOOLS = 120;
const FIND_TOOLS = 'find_tools';
const coreNames = new Set(toolRegistry.filter((t) => t.core && !isRuntimeOnlyTool(t)).map((t) => t.name));
const manifestByName = new Map(toolManifest.map((t) => [t.name, t]));

/**
 * Outils déjà chargés dans la conversation, du plus récent au plus ancien : ceux que `find_tools` a rendus et ceux
 * que le modèle a appelés. Relu à chaque appel depuis la transcription : rien n'est stocké à part.
 */
export function loadedToolNames(messages: readonly StoredMessage[]): string[] {
    const findCalls = new Set<string>();
    const names: string[] = [];
    for (const m of messages) {
        for (const tc of m.toolCalls ?? []) {
            names.push(tc.name);
            if (tc.name === FIND_TOOLS) findCalls.add(tc.id);
        }
        if (m.role === 'tool' && m.toolCallId && findCalls.has(m.toolCallId)) {
            const found = (m.toolResult as { tools?: Array<{ name?: unknown }> } | undefined)?.tools;
            if (Array.isArray(found)) for (const t of found) if (typeof t?.name === 'string') names.push(t.name);
        }
    }
    return [...new Set(names.reverse())];
}

/**
 * Outils offerts au modèle pour cet appel : tout le catalogue s'il tient sous le plafond, sinon les outils `core`
 * (dont `find_tools`) puis ceux déjà chargés dans la conversation, les plus récents d'abord, jusqu'au plafond.
 * `propose_memory` seulement si la mémoire est utilisable (15 §4.4, PC160).
 */
/** Catalogue offrable : sans `propose_memory` si la mémoire n'est pas offerte, sans les outils web non accordés. */
const catalogFor = (memoryOffered: boolean, webTools: readonly string[]): typeof toolManifest =>
    toolManifest.filter((t) => (memoryOffered || t.name !== PROPOSE_MEMORY) && (!WEB_TOOLS.includes(t.name) || webTools.includes(t.name)));

export function toolsForTurn(memoryOffered: boolean, messages: readonly StoredMessage[] = [], webTools: readonly string[] = []): typeof toolManifest {
    const catalog = catalogFor(memoryOffered, webTools);
    if (catalog.length <= MAX_OFFERED_TOOLS) return catalog;
    const allowed = new Set(catalog.map((t) => t.name));
    const order = [...coreNames, ...(memoryOffered ? [PROPOSE_MEMORY] : []), ...loadedToolNames(messages)];
    const picked: typeof toolManifest = [];
    const seen = new Set<string>();
    for (const name of order) {
        if (picked.length >= MAX_OFFERED_TOOLS) break;
        const tool = manifestByName.get(name);
        if (!tool || seen.has(name) || !allowed.has(name)) continue;
        seen.add(name);
        picked.push(tool);
    }
    return picked;
}
/** Taille du catalogue offrable : plus grand que ce qui est offert, des outils restent à découvrir par `find_tools`. */
toolsForTurn.catalogSize = (memoryOffered: boolean, webTools: readonly string[] = []): number => catalogFor(memoryOffered, webTools).length;


export interface TurnContext {
    orgId: string;
    userId: string;
    sessionId: string;
    apiKey: string;
    modelId: string;
    adapter: ProviderAdapter;
    reasoningEffort?: 'low' | 'medium' | 'high';
    /** Souvenirs choisis par l'appareil pour ce tour (15 §4.4) : prompt système seulement, jamais persistés. */
    memory?: readonly MemoryLine[];
    /** Politique `agent_memory` ouverte ET interrupteur du compte allumé : `propose_memory` est offert (15 §4.4). */
    memoryOffered?: boolean;
    /** Outils web du chemin de l'API accordés à ce membre (`apiWebToolsFor`) ; absent : aucun. */
    webTools?: readonly string[];
    /** En-têtes de chaque réponse du fournisseur (limites, `providerAccount.ts`) ; clé de l'org seulement. */
    onProviderResponse?: (headers: Headers) => void;
    /** Jetons d'un appel terminé (compteur du mois, `providerAccount.ts`) ; clé de l'org seulement. */
    onUsage?: (usage: UsageInfo) => void;
}

export interface TurnPersistence {
    /** Ajoute des messages à la transcription persistée et met à jour le statut/pendingToolCall. */
    persist(update: {
        appendMessages: StoredMessage[];
        status: 'idle' | 'awaiting_confirmation' | 'awaiting_client_tool';
        pendingToolCall?: PendingToolCall | null;
    }): Promise<void>;
}

/**
 * Boucle interne partagée par startTurn/resumeTurn : appelle le provider, exécute les tools
 * 'server' non-mutants immédiatement puis relance un appel, et s'arrête (fin du stream SSE) dès
 * qu'un tool mutant ou 'client' doit être confirmé/exécuté ailleurs.
 */
async function* runLoop(ctx: TurnContext, persistence: TurnPersistence, messages: StoredMessage[]): AsyncGenerator<WireEvent> {
    while (true) {
        let textBuffer = '';
        let thinkingBuffer = '';
        let turnUsage: UsageInfo | undefined;
        let pendingCall: { id: string; name: string; argsJson: string } | null = null;
        let finishReason = 'stop';

        try {
            // Recalculé à chaque appel : un `find_tools` du tour charge ses outils pour l'appel suivant.
            const offered = toolsForTurn(ctx.memoryOffered === true, messages, ctx.webTools);
            for await (const ev of ctx.adapter.createCompletion({
                apiKey: ctx.apiKey,
                modelId: ctx.modelId,
                systemPrompt: serverSystemPrompt(ctx.reasoningEffort, ctx.memory, ctx.memoryOffered === true, countAttachments(messages), offered.length < toolsForTurn.catalogSize(ctx.memoryOffered === true, ctx.webTools)),
                messages: messagesForModel(messages),
                tools: offered,
                reasoningEffort: ctx.reasoningEffort,
                ...(ctx.onProviderResponse && { onResponse: ctx.onProviderResponse }),
            })) {
                if (ev.type === 'text') {
                    textBuffer += ev.delta;
                    yield { type: 'text', delta: ev.delta };
                } else if (ev.type === 'thinking') {
                    thinkingBuffer += ev.delta;
                    yield { type: 'thinking', delta: ev.delta };
                } else if (ev.type === 'usage') {
                    turnUsage = {
                        promptTokens: ev.promptTokens,
                        completionTokens: ev.completionTokens,
                        totalTokens: ev.totalTokens,
                        reasoningTokens: ev.reasoningTokens,
                    };
                    try {
                        ctx.onUsage?.(turnUsage);
                    } catch {
                        /* compteur : jamais bloquant */
                    }
                    yield { type: 'usage', ...turnUsage };
                } else if (ev.type === 'tool_call') {
                    pendingCall = ev;
                } else if (ev.type === 'done') {
                    finishReason = ev.finishReason;
                }
            }
        } catch (e: any) {
            yield { type: 'error', error: e?.message || "Erreur lors de l'appel au provider IA." };
            return;
        }

        if (finishReason !== 'tool_calls' || !pendingCall) {
            const assistantMsg: StoredMessage = {
                id: newId('msg'),
                role: 'assistant',
                content: textBuffer,
                thinking: thinkingBuffer || undefined,
                usage: turnUsage,
                createdAt: new Date().toISOString(),
            };
            await persistence.persist({ appendMessages: [assistantMsg], status: 'idle', pendingToolCall: null });
            yield { type: 'done', sessionId: ctx.sessionId };
            return;
        }

        const args = safeJsonParse(pendingCall.argsJson);
        const spec = getToolSpec(pendingCall.name);

        const assistantMsg: StoredMessage = {
            id: newId('msg'),
            role: 'assistant',
            content: textBuffer || null,
            thinking: thinkingBuffer || undefined,
            usage: turnUsage,
            toolCalls: [{
                id: pendingCall.id,
                name: pendingCall.name,
                arguments: args,
                category: spec?.category || 'server',
                mutating: spec?.mutating ?? true,
                status: spec ? 'pending' : 'error',
            }],
            createdAt: new Date().toISOString(),
        };
        messages.push(assistantMsg);

        if (!spec) {
            const toolMsg: StoredMessage = {
                id: newId('msg'),
                role: 'tool',
                content: null,
                toolCallId: pendingCall.id,
                toolResult: { error: `Outil inconnu: ${pendingCall.name}` },
                createdAt: new Date().toISOString(),
            };
            messages.push(toolMsg);
            await persistence.persist({ appendMessages: [assistantMsg, toolMsg], status: 'idle', pendingToolCall: null });
            yield { type: 'tool_call_result', toolCallId: pendingCall.id, name: pendingCall.name, mutating: false, result: toolMsg.toolResult };
            continue;
        }

        if (spec.category === 'server' && shouldAutoExecute(spec)) {
            const result = await spec.execute!({ orgId: ctx.orgId, userId: ctx.userId, args });
            const toolResult = result.ok ? result.data : { error: result.error };
            const toolMsg: StoredMessage = {
                id: newId('msg'),
                role: 'tool',
                content: null,
                toolCallId: pendingCall.id,
                toolResult,
                createdAt: new Date().toISOString(),
            };
            messages.push(toolMsg);
            await persistence.persist({ appendMessages: [assistantMsg, toolMsg], status: 'idle', pendingToolCall: null });
            // `args` accompagne le résultat : la carte « Étapes » (update_steps, 15 §1.4) se dessine depuis les arguments.
            yield { type: 'tool_call_result', toolCallId: pendingCall.id, name: pendingCall.name, args, mutating: false, result: toolResult };
            continue;
        }

        // Tool mutant (serveur) ou tool 'client' : on met la session en pause et on termine le stream.
        const pending: PendingToolCall = {
            id: pendingCall.id,
            name: pendingCall.name,
            args,
            category: spec.category,
            mutating: spec.mutating,
            interactive: !!spec.interactive,
        };
        await persistence.persist({
            appendMessages: [assistantMsg],
            status: spec.category === 'server' ? 'awaiting_confirmation' : 'awaiting_client_tool',
            pendingToolCall: pending,
        });
        yield spec.category === 'server'
            ? { type: 'tool_call_pending', toolCallId: pendingCall.id, name: pendingCall.name, args }
            : { type: 'tool_call_client_required', toolCallId: pendingCall.id, name: pendingCall.name, args, mutating: spec.mutating, interactive: !!spec.interactive };
        return;
    }
}

export function startTurn(ctx: TurnContext, persistence: TurnPersistence, history: StoredMessage[], userText: string): AsyncGenerator<WireEvent> {
    const userMsg: StoredMessage = { id: newId('msg'), role: 'user', content: userText, createdAt: new Date().toISOString() };
    const messages = [...history, userMsg];
    return (async function* () {
        await persistence.persist({ appendMessages: [userMsg], status: 'idle', pendingToolCall: null });
        yield* runLoop(ctx, persistence, messages);
    })();
}

export interface ResumeDecision {
    /** Pour un tool serveur mutant : accepté ou refusé par l'utilisateur. */
    accepted?: boolean;
    /** Pour un tool 'client' : résultat déjà produit par le frontend. */
    clientResult?: any;
}

export function resumeTurn(
    ctx: TurnContext,
    persistence: TurnPersistence,
    history: StoredMessage[],
    pending: PendingToolCall,
    decision: ResumeDecision
): AsyncGenerator<WireEvent> {
    return (async function* () {
        const messages = [...history];
        const spec = getToolSpec(pending.name);
        let toolResult: any;

        if (pending.category === 'client') {
            toolResult = decision.clientResult ?? { error: 'Aucun résultat fourni par le client.' };
        } else if (decision.accepted) {
            if (!spec?.execute) {
                toolResult = { error: `Outil non exécutable côté serveur: ${pending.name}` };
            } else {
                const result = await spec.execute({ orgId: ctx.orgId, userId: ctx.userId, args: pending.args });
                toolResult = result.ok ? result.data : { error: result.error };
            }
        } else {
            toolResult = { error: "Action refusée par l'utilisateur." };
        }

        const toolMsg: StoredMessage = {
            id: newId('msg'),
            role: 'tool',
            content: null,
            toolCallId: pending.id,
            toolResult,
            createdAt: new Date().toISOString(),
        };
        messages.push(toolMsg);

        await persistence.persist({ appendMessages: [toolMsg], status: 'idle', pendingToolCall: null });
        yield { type: 'tool_call_result', toolCallId: pending.id, name: pending.name, mutating: false, result: toolResult } as WireEvent;

        yield* runLoop(ctx, persistence, messages);
    })();
}
