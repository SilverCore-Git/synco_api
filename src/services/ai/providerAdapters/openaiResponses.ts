import type { StoredMessage } from '../types.js';
import type { CreateCompletionParams, NormalizedEvent, ProviderAdapter, UsageInfo } from './types.js';

/**
 * Adaptateur OpenAI sur l'API Responses (`/v1/responses`).
 *
 * Chat Completions refuse les outils dès qu'un modèle raisonne (gpt-6-luna : « Function tools with
 * reasoning_effort are not supported… use /v1/responses ») ; Responses accepte les deux ensemble.
 * Mistral garde l'adaptateur Chat Completions (`openai.ts`) : il ne parle pas Responses.
 *
 * - `store: false` : rien n'est conservé chez OpenAI, la transcription complète est renvoyée à chaque appel.
 * - Un seul appel d'outil par tour (`parallel_tool_calls: false`), comme les autres adaptateurs.
 * - Pas de `reasoning.summary` demandé : OpenAI l'exige d'une organisation vérifiée et renverrait 400
 *   sinon. Un résumé reçu malgré tout est relayé en `thinking`.
 */
export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';

/** Modèles OpenAI à raisonnement (acceptent `reasoning`, refusent une température ≠ 1). */
export function isOpenAiReasoningModel(modelId: string): boolean {
    const m = modelId.toLowerCase();
    return /^(o\d|gpt-([5-9]|\d{2,}))(\b|[-.])/.test(m) && !/-chat(-|$)/.test(m);
}

const asText = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

export function toResponsesInput(messages: StoredMessage[]): unknown[] {
    const input: unknown[] = [];
    for (const m of messages) {
        if (m.role === 'tool') {
            input.push({ type: 'function_call_output', call_id: m.toolCallId, output: asText(m.toolResult) });
            continue;
        }
        if (m.content) input.push({ role: m.role, content: m.content });
        if (m.role === 'assistant') {
            for (const tc of m.toolCalls ?? []) {
                input.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) });
            }
        }
    }
    return input;
}

export function buildResponsesBody(params: CreateCompletionParams): Record<string, unknown> {
    const body: Record<string, unknown> = {
        model: params.modelId,
        instructions: params.systemPrompt,
        input: toResponsesInput(params.messages),
        stream: true,
        store: false,
    };
    if (isOpenAiReasoningModel(params.modelId)) body.reasoning = { effort: params.reasoningEffort ?? 'medium' };
    else body.temperature = 0.5;
    if (params.tools.length > 0) {
        body.tools = params.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
        body.tool_choice = 'auto';
        body.parallel_tool_calls = false;
    }
    return body;
}

/** Événement SSE de l'API Responses (seuls les champs lus). */
interface ResponsesEvent {
    type?: string;
    delta?: string;
    item?: { type?: string; call_id?: string; name?: string; arguments?: string };
    response?: {
        usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number; output_tokens_details?: { reasoning_tokens?: number } };
        incomplete_details?: { reason?: string } | null;
        error?: { code?: string; message?: string } | null;
    };
    code?: string;
    message?: string;
}

const failure = (code: string | undefined, message: string | undefined): Error =>
    new Error(`Provider IA en erreur (${code || 'response_failed'}): ${(message || '').slice(0, 500)}`);

export function createOpenAiResponsesAdapter(opts: { url?: string; fetchImpl?: typeof fetch } = {}): ProviderAdapter {
    const doFetch = opts.fetchImpl ?? fetch;
    const url = opts.url ?? OPENAI_RESPONSES_URL;
    return {
        async *createCompletion(params: CreateCompletionParams): AsyncGenerator<NormalizedEvent> {
            const res = await doFetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${params.apiKey}` },
                body: JSON.stringify(buildResponsesBody(params)),
                redirect: 'error',
            });
            params.onResponse?.(res.headers);
            if (!res.ok || !res.body) {
                const errText = await res.text().catch(() => '');
                throw new Error(`Provider IA en erreur (${res.status}): ${errText.slice(0, 500)}`);
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let call: { id: string; name: string; argsJson: string } | null = null;
            let usage: UsageInfo | null = null;
            let finishReason = 'stop';
            let completed = false;

            const handle = (ev: ResponsesEvent): NormalizedEvent | null => {
                switch (ev.type) {
                    case 'response.output_text.delta':
                        return ev.delta ? { type: 'text', delta: ev.delta } : null;
                    case 'response.reasoning_summary_text.delta':
                        return ev.delta ? { type: 'thinking', delta: ev.delta } : null;
                    case 'response.output_item.done':
                        // Arguments complets ici : inutile d'assembler les `function_call_arguments.delta`.
                        if (ev.item?.type === 'function_call' && !call && ev.item.call_id && ev.item.name) {
                            call = { id: ev.item.call_id, name: ev.item.name, argsJson: ev.item.arguments || '{}' };
                        }
                        return null;
                    case 'response.completed':
                    case 'response.incomplete': {
                        completed = true;
                        const u = ev.response?.usage;
                        if (u) {
                            usage = {
                                promptTokens: u.input_tokens,
                                completionTokens: u.output_tokens,
                                totalTokens: u.total_tokens,
                                reasoningTokens: u.output_tokens_details?.reasoning_tokens,
                            };
                        }
                        if (ev.type === 'response.incomplete') {
                            const reason = ev.response?.incomplete_details?.reason;
                            finishReason = reason === 'max_output_tokens' ? 'length' : reason || 'incomplete';
                        }
                        return null;
                    }
                    case 'response.failed':
                        throw failure(ev.response?.error?.code, ev.response?.error?.message);
                    case 'error':
                        throw failure(ev.code, ev.message);
                    default:
                        return null;
                }
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:')) continue;
                    let ev: ResponsesEvent;
                    try {
                        ev = JSON.parse(trimmed.slice(5).trim());
                    } catch {
                        continue;
                    }
                    const out = handle(ev);
                    if (out) yield out;
                }
            }
            if (!completed) throw failure('stream_cut', 'flux interrompu avant la fin de la réponse');

            const finalCall = call as { id: string; name: string; argsJson: string } | null;
            if (finalCall && finishReason === 'stop') {
                finishReason = 'tool_calls';
                yield { type: 'tool_call', ...finalCall };
            }
            if (usage) yield { type: 'usage', ...(usage as UsageInfo) };
            yield { type: 'done', finishReason };
        },
    };
}
