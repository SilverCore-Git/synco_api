import { describe, expect, test } from 'bun:test';
import type { StoredMessage } from '../types.js';
import { buildResponsesBody, createOpenAiResponsesAdapter, isOpenAiReasoningModel, toResponsesInput } from './openaiResponses.js';
import type { NormalizedEvent } from './types.js';

const KEY = ['sk', 'fictif', 'secret'].join('-');
const msg = (m: Partial<StoredMessage> & Pick<StoredMessage, 'role'>): StoredMessage => ({ id: 'x', content: null, createdAt: '', ...m });
const sse = (...events: object[]): string => events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join('');
const tools = [{ name: 'list_spaces', description: 'd', parameters: { type: 'object' } }];
const params = (over = {}) => ({
    apiKey: KEY, modelId: 'gpt-6-luna', systemPrompt: 'sys', tools, messages: [msg({ role: 'user', content: 'Bonjour' })], ...over,
});

function streamOf(text: string, chunk = 13): ReadableStream<Uint8Array> {
    const bytes = new TextEncoder().encode(text);
    let i = 0;
    return new ReadableStream({
        pull(c) {
            if (i >= bytes.length) return c.close();
            c.enqueue(bytes.slice(i, i + chunk));
            i += chunk;
        },
    });
}

async function run(body: string, over = {}): Promise<{ events: NormalizedEvent[]; sent: any }> {
    let sent: any;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
        sent = JSON.parse(String(init.body));
        return new Response(streamOf(body), { status: 200 });
    }) as unknown as typeof fetch;
    const events: NormalizedEvent[] = [];
    for await (const e of createOpenAiResponsesAdapter({ fetchImpl }).createCompletion(params(over))) events.push(e);
    return { events, sent };
}

describe('corps de requête', () => {
    test('modèle à raisonnement : effort + outils ensemble, sans température', () => {
        const b = buildResponsesBody(params({ reasoningEffort: 'high' })) as any;
        expect(b.instructions).toBe('sys');
        expect(b.store).toBe(false);
        expect(b.reasoning).toEqual({ effort: 'high' });
        expect(b.temperature).toBeUndefined();
        expect(b.tools[0]).toEqual({ type: 'function', name: 'list_spaces', description: 'd', parameters: { type: 'object' } });
        expect(b.parallel_tool_calls).toBe(false);
        expect((buildResponsesBody(params()) as any).reasoning).toEqual({ effort: 'medium' });
    });

    test('modèle sans raisonnement : température, jamais de `reasoning`', () => {
        const b = buildResponsesBody(params({ modelId: 'gpt-4o' })) as any;
        expect(b.reasoning).toBeUndefined();
        expect(b.temperature).toBe(0.5);
    });

    test('détection des modèles à raisonnement', () => {
        for (const m of ['gpt-6-luna', 'gpt-5', 'gpt-5-mini', 'o3', 'o4-mini', 'gpt-5.1']) expect(isOpenAiReasoningModel(m)).toBe(true);
        for (const m of ['gpt-4o', 'gpt-4.1-mini', 'gpt-5-chat-latest', 'omni-moderation']) expect(isOpenAiReasoningModel(m)).toBe(false);
    });

    test('transcription : appels et résultats d\'outils en items', () => {
        const input = toResponsesInput([
            msg({ role: 'user', content: 'a' }),
            msg({ role: 'assistant', content: 'je regarde', toolCalls: [{ id: 'call_1', name: 'n', arguments: { q: 1 }, category: 'server', mutating: false, status: 'done' }] }),
            msg({ role: 'tool', toolCallId: 'call_1', toolResult: { ok: true } }),
        ]);
        expect(input).toEqual([
            { role: 'user', content: 'a' },
            { role: 'assistant', content: 'je regarde' },
            { type: 'function_call', call_id: 'call_1', name: 'n', arguments: '{"q":1}' },
            { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
        ]);
    });
});

describe('flux', () => {
    test('texte, résumé de raisonnement et usage', async () => {
        const { events } = await run(sse(
            { type: 'response.created' },
            { type: 'response.reasoning_summary_text.delta', delta: 'je pense' },
            { type: 'response.output_text.delta', delta: 'Bon' },
            { type: 'response.output_text.delta', delta: 'jour' },
            { type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, output_tokens_details: { reasoning_tokens: 1 } } } },
        ));
        expect(events).toEqual([
            { type: 'thinking', delta: 'je pense' },
            { type: 'text', delta: 'Bon' },
            { type: 'text', delta: 'jour' },
            { type: 'usage', promptTokens: 5, completionTokens: 3, totalTokens: 8, reasoningTokens: 1 },
            { type: 'done', finishReason: 'stop' },
        ]);
    });

    test('appel d\'outil', async () => {
        const { events, sent } = await run(sse(
            { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'call_9', name: 'list_spaces', arguments: '' } },
            { type: 'response.function_call_arguments.delta', delta: '{"a"' },
            { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_9', name: 'list_spaces', arguments: '{"a":1}' } },
            { type: 'response.completed', response: {} },
        ));
        expect(sent.reasoning).toEqual({ effort: 'medium' });
        expect(events).toEqual([
            { type: 'tool_call', id: 'call_9', name: 'list_spaces', argsJson: '{"a":1}' },
            { type: 'done', finishReason: 'tool_calls' },
        ]);
    });

    test('réponse tronquée : length', async () => {
        const { events } = await run(sse({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }));
        expect(events[events.length - 1]).toEqual({ type: 'done', finishReason: 'length' });
    });

    test('échec et flux coupé sont des erreurs', async () => {
        await expect(run(sse({ type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } }))).rejects.toThrow('server_error');
        await expect(run(sse({ type: 'response.output_text.delta', delta: 'a' }))).rejects.toThrow('stream_cut');
    });

    test('erreur HTTP relayée', async () => {
        const fetchImpl = (async () => new Response('{"error":"x"}', { status: 400 })) as unknown as typeof fetch;
        const gen = createOpenAiResponsesAdapter({ fetchImpl }).createCompletion(params());
        await expect(gen.next()).rejects.toThrow('Provider IA en erreur (400)');
    });
});
