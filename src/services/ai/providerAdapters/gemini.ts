import type { StoredMessage } from '../types.js';
import type { CreateCompletionParams, NormalizedEvent, ProviderAdapter, UsageInfo } from './types.js';

function toGeminiContents(messages: StoredMessage[]): any[] {
    // Gemini's functionResponse.name must match the ORIGINAL tool name, not our internal call id —
    // build a lookup from every toolCalls[] entry seen so far.
    const nameByCallId = new Map<string, string>();
    for (const m of messages) {
        for (const tc of m.toolCalls || []) nameByCallId.set(tc.id, tc.name);
    }

    const contents: any[] = [];

    for (const m of messages) {
        if (m.role === 'tool') {
            const name = (m.toolCallId && nameByCallId.get(m.toolCallId)) || 'unknown_tool';
            contents.push({
                role: 'function',
                parts: [{ functionResponse: { name, response: { result: m.toolResult ?? null } } }],
            });
            continue;
        }

        if (m.role === 'assistant' && m.toolCalls?.length) {
            const parts: any[] = [];
            if (m.content) parts.push({ text: m.content });
            for (const tc of m.toolCalls) {
                parts.push({ functionCall: { name: tc.name, args: tc.arguments ?? {} } });
            }
            contents.push({ role: 'model', parts });
            continue;
        }

        contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content || '' }] });
    }

    return contents;
}

/**
 * Adaptateur Gemini — traduction réelle (contrairement à Mistral, wrapper fin autour d'OpenAI).
 * Comme pour OpenAI, on ne traite qu'un seul functionCall par tour même si plusieurs parts en
 * contiennent (limitation v1 assumée, cf. openai.ts).
 */
export function createGeminiAdapter(): ProviderAdapter {
    return {
        async *createCompletion(params: CreateCompletionParams): AsyncGenerator<NormalizedEvent> {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${params.modelId}:streamGenerateContent?alt=sse&key=${params.apiKey}`;

            const body: any = {
                contents: toGeminiContents(params.messages),
                systemInstruction: { parts: [{ text: params.systemPrompt }] },
                generationConfig: { temperature: 0.5 },
            };

            if (params.tools.length > 0) {
                body.tools = [{
                    functionDeclarations: params.tools.map((t) => ({
                        name: t.name,
                        description: t.description,
                        parameters: t.parameters,
                    })),
                }];
            }

            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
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

            let toolCallName: string | null = null;
            let toolCallArgs: any = null;
            let sawFunctionCall = false;
            let usage: UsageInfo | null = null;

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
                    if (!payload || payload === '[DONE]') continue;

                    let json: any;
                    try {
                        json = JSON.parse(payload);
                    } catch {
                        continue;
                    }

                    // usageMetadata est un frère de candidates, cumulatif à chaque chunk : le
                    // dernier reçu avant la fin du flux est le bon.
                    if (json.usageMetadata) {
                        usage = {
                            promptTokens: json.usageMetadata.promptTokenCount,
                            completionTokens: json.usageMetadata.candidatesTokenCount,
                            totalTokens: json.usageMetadata.totalTokenCount,
                            reasoningTokens: json.usageMetadata.thoughtsTokenCount,
                        };
                    }

                    const parts = json.candidates?.[0]?.content?.parts || [];
                    for (const part of parts) {
                        if (typeof part.text === 'string' && part.text.length > 0) {
                            // Présent seulement quand generationConfig.thinkingConfig.includeThoughts
                            // est demandé (Phase 4) — inerte sinon, part.thought reste undefined.
                            yield part.thought === true
                                ? { type: 'thinking', delta: part.text }
                                : { type: 'text', delta: part.text };
                        }
                        if (part.functionCall && !sawFunctionCall) {
                            sawFunctionCall = true;
                            toolCallName = part.functionCall.name;
                            toolCallArgs = part.functionCall.args || {};
                        }
                    }
                }
            }

            if (usage) yield { type: 'usage', ...usage };

            if (sawFunctionCall && toolCallName) {
                yield { type: 'tool_call', id: `call_${Date.now()}`, name: toolCallName, argsJson: JSON.stringify(toolCallArgs) };
                yield { type: 'done', finishReason: 'tool_calls' };
            } else {
                yield { type: 'done', finishReason: 'stop' };
            }
        },
    };
}
