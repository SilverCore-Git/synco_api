import type { StoredMessage } from '../types.js';
import type { CreateCompletionParams, NormalizedEvent, ProviderAdapter, UsageInfo } from './types.js';

/** URL fixe de l'API Messages (jamais une adresse fournie par un client, PC153). */
export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';
const MAX_OUTPUT_TOKENS = 16000;
const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 5000;

/** Erreur du fournisseur sans le moindre texte de sa part (il peut recopier le contenu ou la clé). */
export class AnthropicApiError extends Error {
    constructor(readonly status: number, readonly errorType: string, readonly retryable: boolean) {
        super(`Provider IA en erreur (${status}${errorType ? `, ${errorType}` : ''})`);
    }
}

/** Liste fermée des `error.type` de l'API : tout autre texte (le fournisseur pourrait y recopier du contenu) devient `unknown`. */
const ERROR_TYPES = new Set([
    'invalid_request_error', 'authentication_error', 'billing_error', 'permission_error', 'not_found_error',
    'request_too_large', 'rate_limit_error', 'timeout_error', 'api_error', 'overloaded_error',
]);
export const safeErrorType = (v: unknown): string => (typeof v === 'string' && ERROR_TYPES.has(v) ? v : 'unknown');

/** Ligne SSE la plus longue acceptée (comme le worker du runtime) : au-delà, flux refusé. */
export const MAX_SSE_LINE = 1024 * 1024;
const MAX_SIGNATURE_BYTES = 256 * 1024;

/**
 * Blocs de raisonnement signés du message qui contient le `tool_use` : l'API les exige, inchangés, quand la boucle
 * d'outils continue (réflexion active). Gardés en mémoire du processus seulement (jamais en base ni envoyés au
 * client), par identifiant du premier appel d'outil, 30 minutes, 64 entrées au plus.
 */
const REASONING_TTL_MS = 30 * 60 * 1000;
const REASONING_MAX = 64;
const reasoningStore = new Map<string, { at: number; blocks: WireBlock[] }>();
export const rememberReasoning = (firstCallId: string, blocks: WireBlock[], now = Date.now()): void => {
    if (blocks.length === 0) return;
    const key = cleanId(firstCallId);
    reasoningStore.delete(key);
    reasoningStore.set(key, { at: now, blocks });
    while (reasoningStore.size > REASONING_MAX) reasoningStore.delete(reasoningStore.keys().next().value as string);
};
const recallReasoning = (firstCallId: string, now = Date.now()): WireBlock[] => {
    const e = reasoningStore.get(cleanId(firstCallId));
    return e && now - e.at <= REASONING_TTL_MS ? e.blocks.map((b) => ({ ...b })) : [];
};
export const clearReasoningForTests = (): void => reasoningStore.clear();

/** Réessayable : débit (429), surcharge (529), erreurs 5xx, coupure réseau. */
export const isRetryableStatus = (status: number): boolean => status === 429 || status === 529 || status >= 500;

interface WireBlock { type: string; [key: string]: unknown }

/** Modèles qui acceptent `thinking: adaptive` (Opus 4.6+, Sonnet 4.6+/5+, Haiku 5+, Fable, Mythos). */
export function supportsAdaptiveThinking(modelId: string): boolean {
    return /^claude-(fable|mythos|opus-5|opus-4-[678]|sonnet-5|sonnet-4-6|haiku-5)/.test(modelId);
}

interface WireMessage { role: 'user' | 'assistant'; content: string | WireBlock[] }

/** Événement SSE de l'API Messages (seuls les champs lus). */
interface SseEvent {
    type?: string;
    index?: number;
    message?: { usage?: SseUsage };
    content_block?: { type?: string; id?: string; name?: string; text?: string; data?: string };
    delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string };
    usage?: SseUsage;
    error?: { type?: string };
}
interface SseUsage { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number }

/** `^[a-zA-Z0-9_-]+$` exigé par l'API pour les identifiants d'appel d'outil. */
const cleanId = (id: string | undefined): string => (id || 'call').replace(/[^a-zA-Z0-9_-]/g, '_') || 'call';

export function toAnthropicMessages(messages: StoredMessage[]): WireMessage[] {
    const wire: WireMessage[] = [];
    for (const m of messages) {
        if (m.role === 'tool') {
            const block: WireBlock = {
                type: 'tool_result',
                tool_use_id: cleanId(m.toolCallId),
                content: typeof m.toolResult === 'string' ? m.toolResult : JSON.stringify(m.toolResult ?? null),
            };
            const last = wire[wire.length - 1];
            if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) {
                last.content.push(block);
            } else {
                wire.push({ role: 'user', content: [block] });
            }
            continue;
        }
        if (m.role === 'assistant') {
            // Tour d'outils : blocs de raisonnement signés d'abord, inchangés (l'API les exige avec le `tool_use`).
            const blocks: WireBlock[] = m.toolCalls?.length ? recallReasoning(m.toolCalls[0].id) : [];
            if (m.content && m.content.trim()) blocks.push({ type: 'text', text: m.content });
            for (const tc of m.toolCalls || []) {
                blocks.push({ type: 'tool_use', id: cleanId(tc.id), name: tc.name, input: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {} });
            }
            if (blocks.length === 0) blocks.push({ type: 'text', text: '.' });
            wire.push({ role: 'assistant', content: blocks });
            continue;
        }
        wire.push({ role: 'user', content: m.content || '' });
    }
    return wire;
}

export function buildAnthropicBody(params: CreateCompletionParams): Record<string, unknown> {
    const body: Record<string, unknown> = {
        model: params.modelId,
        system: params.systemPrompt,
        messages: toAnthropicMessages(params.messages),
        stream: true,
        max_tokens: MAX_OUTPUT_TOKENS,
    };
    if (supportsAdaptiveThinking(params.modelId)) body.thinking = { type: 'adaptive', display: 'summarized' };
    if (params.tools.length > 0) {
        body.tools = params.tools.map((t) => {
            const schema: Record<string, unknown> = t.parameters && typeof t.parameters === 'object' ? t.parameters : {};
            return { name: t.name, description: t.description, input_schema: schema.type ? schema : { type: 'object', ...schema } };
        });
        body.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
    }
    return body;
}

export interface AnthropicAdapterOptions {
    /** Tests seulement. */
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
}

/**
 * Adaptateur de l'API Messages d'Anthropic (traduction native : outils `tool_use`, flux SSE, réflexion
 * `thinking_delta`). Un seul appel d'outil par tour (`disable_parallel_tool_use`), comme les autres adaptateurs.
 * Les erreurs réessayables (429, 529, 5xx, coupure avant le premier octet) sont rejouées deux fois avant tout événement.
 */
export function createAnthropicAdapter(opts: AnthropicAdapterOptions = {}): ProviderAdapter {
    const doFetch = opts.fetchImpl ?? fetch;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    return {
        async *createCompletion(params: CreateCompletionParams): AsyncGenerator<NormalizedEvent> {
            const payload = JSON.stringify(buildAnthropicBody(params));
            let res: Response | null = null;
            for (let attempt = 0; ; attempt++) {
                let failure: AnthropicApiError;
                try {
                    res = await doFetch(ANTHROPIC_MESSAGES_URL, {
                        method: 'POST',
                        headers: {
                            'content-type': 'application/json',
                            'x-api-key': params.apiKey,
                            'anthropic-version': ANTHROPIC_VERSION,
                        },
                        body: payload,
                        redirect: 'error',
                    });
                    params.onResponse?.(res.headers);
                    if (res.ok && res.body) break;
                    let errorType = '';
                    try { errorType = safeErrorType(((await res.json()) as SseEvent)?.error?.type); } catch { /* corps illisible */ }
                    failure = new AnthropicApiError(res.status, errorType, isRetryableStatus(res.status));
                    const retryAfter = Number(res.headers.get('retry-after'));
                    if (failure.retryable && attempt < MAX_RETRIES) {
                        await sleep(Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt, MAX_RETRY_WAIT_MS));
                        continue;
                    }
                } catch (e) {
                    if (e instanceof AnthropicApiError) throw e;
                    failure = new AnthropicApiError(0, 'network_error', true);
                    if (attempt < MAX_RETRIES) { await sleep(500 * 2 ** attempt); continue; }
                }
                throw failure;
            }

            const reader = res!.body!.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            // Blocs en cours, par index : on ne garde que l'appel d'outil (id, nom, arguments JSON accumulés).
            const blocks = new Map<number, { kind: string; id: string; name: string; args: string; thinking: string; signature: string; data: string }>();
            const reasoning: WireBlock[] = [];
            let toolCall: { id: string; name: string; args: string } | null = null;
            let stopReason = 'end_turn';
            let inputTokens: number | undefined;
            let outputTokens: number | undefined;
            let sawStop = false;

            const handle = function* (json: SseEvent): Generator<NormalizedEvent> {
                switch (json.type) {
                    case 'error':
                        throw new AnthropicApiError(0, safeErrorType(json.error?.type), json.error?.type === 'overloaded_error');
                    case 'message_start': {
                        const u = json.message?.usage;
                        if (u) {
                            inputTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
                            outputTokens = u.output_tokens ?? outputTokens;
                        }
                        break;
                    }
                    case 'content_block_start': {
                        const cb = json.content_block ?? {};
                        blocks.set(json.index ?? 0, { kind: String(cb.type), id: String(cb.id ?? ''), name: String(cb.name ?? ''), args: '', thinking: '', signature: '', data: typeof cb.data === 'string' ? cb.data.slice(0, MAX_SIGNATURE_BYTES) : '' });
                        if (cb.type === 'text' && cb.text) yield { type: 'text', delta: cb.text };
                        break;
                    }
                    case 'content_block_delta': {
                        const d = json.delta ?? {};
                        if (d.type === 'text_delta' && d.text) yield { type: 'text', delta: d.text };
                        else if (d.type === 'thinking_delta' && d.thinking) {
                            const b = blocks.get(json.index ?? 0);
                            if (b && b.thinking.length < MAX_SIGNATURE_BYTES * 16) b.thinking += d.thinking;
                            yield { type: 'thinking', delta: d.thinking };
                        } else if (d.type === 'signature_delta' && typeof d.signature === 'string') {
                            const b = blocks.get(json.index ?? 0);
                            if (b) b.signature = d.signature.slice(0, MAX_SIGNATURE_BYTES);
                        }
                        else if (d.type === 'input_json_delta') {
                            const b = blocks.get(json.index ?? 0);
                            if (b) b.args += d.partial_json ?? '';
                        }
                        break;
                    }
                    case 'content_block_stop': {
                        const b = blocks.get(json.index ?? 0);
                        if (b?.kind === 'thinking' && b.signature && reasoning.length < 8) reasoning.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
                        else if (b?.kind === 'redacted_thinking' && b.data && reasoning.length < 8) reasoning.push({ type: 'redacted_thinking', data: b.data });
                        if (b?.kind === 'tool_use' && b.name && !toolCall) toolCall = { id: b.id, name: b.name, args: b.args };
                        blocks.delete(json.index ?? 0);
                        break;
                    }
                    case 'message_delta':
                        if (json.delta?.stop_reason) stopReason = json.delta.stop_reason;
                        if (json.usage?.output_tokens !== undefined) outputTokens = json.usage.output_tokens;
                        break;
                    case 'message_stop':
                        sawStop = true;
                        break;
                }
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                if (buffer.length > MAX_SSE_LINE) throw new AnthropicApiError(0, 'stream_too_large', false);
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:')) continue;
                    const payload = trimmed.slice(5).trim();
                    if (!payload) continue;
                    let json: SseEvent;
                    try { json = JSON.parse(payload) as SseEvent; } catch { continue; }
                    yield* handle(json);
                }
            }
            // Flux fermé avant `message_stop` : réponse tronquée, jamais passée pour complète.
            if (!sawStop) throw new AnthropicApiError(0, 'stream_truncated', true);

            const usage: UsageInfo = {
                promptTokens: inputTokens,
                completionTokens: outputTokens,
                totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
            };
            if (inputTokens !== undefined || outputTokens !== undefined) yield { type: 'usage', ...usage };

            const call = toolCall as { id: string; name: string; args: string } | null;
            if (call) {
                rememberReasoning(call.id, reasoning);
                yield { type: 'tool_call', id: call.id, name: call.name, argsJson: call.args || '{}' };
                yield { type: 'done', finishReason: 'tool_calls' };
            } else {
                yield { type: 'done', finishReason: stopReason === 'max_tokens' ? 'length' : stopReason === 'end_turn' || stopReason === 'stop_sequence' ? 'stop' : stopReason };
            }
        },
    };
}
