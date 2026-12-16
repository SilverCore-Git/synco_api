import type { StoredMessage } from '../types.js';
import type { CreateCompletionParams, NormalizedEvent, ProviderAdapter, UsageInfo } from './types.js';
import { ThinkTagSplitter } from './thinkTagSplitter.js';

function toWireMessages(systemPrompt: string, messages: StoredMessage[]): any[] {
    const wire: any[] = [{ role: 'system', content: systemPrompt }];

    for (const m of messages) {
        if (m.role === 'tool') {
            wire.push({
                role: 'tool',
                tool_call_id: m.toolCallId,
                content: typeof m.toolResult === 'string' ? m.toolResult : JSON.stringify(m.toolResult ?? null),
            });
            continue;
        }

        if (m.role === 'assistant' && m.toolCalls?.length) {
            wire.push({
                role: 'assistant',
                content: m.content,
                tool_calls: m.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
                })),
            });
            continue;
        }

        wire.push({ role: m.role, content: m.content });
    }

    return wire;
}

/**
 * Adaptateur OpenAI (et tout provider parlant le même format wire — Mistral/custom en réutiliseront
 * une version fine en Phase 3). Le parallel tool calling est désactivé : on ne traite qu'un seul
 * tool_call par tour, ce qui simplifie beaucoup la machine à états côté AiTurnRunner.
 */
export function createOpenAiAdapter(baseUrl = 'https://api.openai.com/v1/chat/completions'): ProviderAdapter {
    return {
        async *createCompletion(params: CreateCompletionParams): AsyncGenerator<NormalizedEvent> {
            const body: any = {
                model: params.modelId,
                messages: toWireMessages(params.systemPrompt, params.messages),
                stream: true,
                stream_options: { include_usage: true },
                temperature: 0.5,
            };

            if (params.tools.length > 0) {
                body.tools = params.tools.map((t) => ({
                    type: 'function',
                    function: { name: t.name, description: t.description, parameters: t.parameters },
                }));
                body.tool_choice = 'auto';
                body.parallel_tool_calls = false;
            }

            const res = await fetch(baseUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${params.apiKey}`,
                },
                body: JSON.stringify(body),
            });
            params.onResponse?.(res.headers);

            if (!res.ok || !res.body) {
                const errText = await res.text().catch(() => '');
                throw new Error(`Provider IA en erreur (${res.status}): ${errText.slice(0, 500)}`);
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            let toolCallId: string | null = null;
            let toolCallName: string | null = null;
            let toolCallArgs = '';
            let finishReason: string = 'stop';
            let usage: UsageInfo | null = null;
            // Inoffensif pour OpenAI (jamais de <think> dans son flux) ; utile pour un modèle Mistral
            // Magistral (reasoning), qui expose son raisonnement inline plutôt que via un champ dédié.
            const thinkSplitter = new ThinkTagSplitter();

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });

                const lines = buffer.split('\n');
                buffer = lines.pop() || '';

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:')) continue;
                    const payload = trimmed.slice(5).trim();
                    if (payload === '[DONE]') continue;

                    let json: any;
                    try {
                        json = JSON.parse(payload);
                    } catch {
                        continue;
                    }

                    // Le chunk final (choices: []) porte l'usage quand stream_options.include_usage
                    // est demandé : il faut le lire avant le `continue` sur choice manquant.
                    if (json.usage) {
                        usage = {
                            promptTokens: json.usage.prompt_tokens,
                            completionTokens: json.usage.completion_tokens,
                            totalTokens: json.usage.total_tokens,
                            reasoningTokens: json.usage.completion_tokens_details?.reasoning_tokens,
                        };
                    }

                    const choice = json.choices?.[0];
                    if (!choice) continue;

                    const delta = choice.delta || {};

                    if (typeof delta.content === 'string' && delta.content.length > 0) {
                        const { text, thinking } = thinkSplitter.push(delta.content);
                        if (thinking) yield { type: 'thinking', delta: thinking };
                        if (text) yield { type: 'text', delta: text };
                    }

                    const tc = delta.tool_calls?.[0];
                    if (tc) {
                        if (tc.id) toolCallId = tc.id;
                        if (tc.function?.name) toolCallName = tc.function.name;
                        if (tc.function?.arguments) toolCallArgs += tc.function.arguments;
                    }

                    if (choice.finish_reason) {
                        finishReason = choice.finish_reason;
                    }
                }
            }

            if (finishReason === 'tool_calls' && toolCallId && toolCallName) {
                yield { type: 'tool_call', id: toolCallId, name: toolCallName, argsJson: toolCallArgs || '{}' };
            }

            if (usage) yield { type: 'usage', ...usage };

            yield { type: 'done', finishReason };
        },
    };
}
