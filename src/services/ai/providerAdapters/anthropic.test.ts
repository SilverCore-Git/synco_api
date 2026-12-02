import { describe, expect, test } from 'bun:test';
import type { StoredMessage } from '../types.js';
import {
    ANTHROPIC_MESSAGES_URL, AnthropicApiError, buildAnthropicBody, createAnthropicAdapter, supportsAdaptiveThinking, toAnthropicMessages,
} from './anthropic.js';
import type { NormalizedEvent } from './types.js';

const KEY = ['sk', 'ant', 'fictif', 'secret'].join('-');
const msg = (m: Partial<StoredMessage> & Pick<StoredMessage, 'role'>): StoredMessage => ({ id: 'x', content: null, createdAt: '', ...m });
const sse = (...events: object[]): string => events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join('');

function streamOf(text: string, chunk = 17): ReadableStream<Uint8Array> {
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

async function collect(gen: AsyncGenerator<NormalizedEvent>): Promise<NormalizedEvent[]> {
    const out: NormalizedEvent[] = [];
    for await (const e of gen) out.push(e);
    return out;
}

const params = (over = {}) => ({
    apiKey: KEY, modelId: 'claude-sonnet-5-5', systemPrompt: 'sys', tools: [], messages: [msg({ role: 'user', content: 'Bonjour' })], ...over,
});

describe('corps de requête', () => {
    test('outils, réflexion adaptative, un seul appel d\'outil, jamais de température', () => {
        const body = buildAnthropicBody(params({ tools: [{ name: 'list_spaces', description: 'd', parameters: {} }] })) as any;
        expect(body.system).toBe('sys');
        expect(body.stream).toBe(true);
        expect(body.temperature).toBeUndefined();
        expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
        expect(body.tools[0].input_schema).toEqual({ type: 'object' });
        expect(body.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
        expect((buildAnthropicBody(params({ modelId: 'claude-haiku-4-5' })) as any).thinking).toBeUndefined();
        expect(supportsAdaptiveThinking('claude-opus-5-5') && !supportsAdaptiveThinking('gpt-4o')).toBe(true);
    });

    test('résultats d\'outils regroupés en un message user, identifiants nettoyés', () => {
        const wire = toAnthropicMessages([
            msg({ role: 'user', content: 'a' }),
            msg({ role: 'assistant', content: 'je regarde', toolCalls: [{ id: 'call.1', name: 'n', arguments: { q: 1 }, category: 'server', mutating: false, status: 'done' }] }),
            msg({ role: 'tool', toolCallId: 'call.1', toolResult: { ok: true } }),
            msg({ role: 'tool', toolCallId: 'call.2', toolResult: 'texte' }),
        ]);
        expect(wire).toHaveLength(3);
        expect((wire[1].content as any[])[1]).toEqual({ type: 'tool_use', id: 'call_1', name: 'n', input: { q: 1 } });
        expect(wire[2].content).toEqual([
            { type: 'tool_result', tool_use_id: 'call_1', content: '{"ok":true}' },
            { type: 'tool_result', tool_use_id: 'call_2', content: 'texte' },
        ]);
    });
});

describe('appel et flux', () => {
    test('URL fixe, x-api-key et version en en-têtes, clé jamais dans le corps ; texte, réflexion, usage', async () => {
        const seen: Array<{ url: string; init: RequestInit }> = [];
        const fetchImpl = (async (url: string, init: RequestInit) => {
            seen.push({ url, init });
            return new Response(streamOf(sse(
                { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 1 } } },
                { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
                { type: 'content_block_stop', index: 0 },
                { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Bon' } },
                { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'jour' } },
                { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
                { type: 'message_stop' },
            )), { status: 200 });
        }) as unknown as typeof fetch;
        const events = await collect(createAnthropicAdapter({ fetchImpl }).createCompletion(params()));
        expect(seen[0].url).toBe(ANTHROPIC_MESSAGES_URL);
        const h = seen[0].init.headers as Record<string, string>;
        expect(h['x-api-key']).toBe(KEY);
        expect(h['anthropic-version']).toBe('2023-06-01');
        expect(String(seen[0].init.body)).not.toContain(KEY);
        expect(events).toEqual([
            { type: 'thinking', delta: 'hm' },
            { type: 'text', delta: 'Bon' },
            { type: 'text', delta: 'jour' },
            { type: 'usage', promptTokens: 15, completionTokens: 7, totalTokens: 22 },
            { type: 'done', finishReason: 'stop' },
        ]);
    });

    test('appel d\'outil réassemblé (arguments en morceaux)', async () => {
        const fetchImpl = (async () => new Response(streamOf(sse(
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_9', name: 'search', input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"que' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'ry":"wifi"}' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
            { type: 'message_stop' },
        )), { status: 200 })) as unknown as typeof fetch;
        const events = await collect(createAnthropicAdapter({ fetchImpl }).createCompletion(params()));
        expect(events.find((e) => e.type === 'tool_call')).toEqual({ type: 'tool_call', id: 'toolu_9', name: 'search', argsJson: '{"query":"wifi"}' });
        expect(events[events.length - 1]).toEqual({ type: 'done', finishReason: 'tool_calls' });
    });

    test('flux coupé avant message_stop : erreur réessayable, jamais une réponse tronquée', async () => {
        const fetchImpl = (async () => new Response(streamOf(sse(
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Bon' } },
        )), { status: 200 })) as unknown as typeof fetch;
        await expect(collect(createAnthropicAdapter({ fetchImpl }).createCompletion(params()))).rejects.toMatchObject({ retryable: true });
    });
});

describe('erreurs', () => {
    const adapter = (statuses: number[], waits: number[] = []) => {
        let n = 0;
        const fetchImpl = (async () => {
            const status = statuses[Math.min(n++, statuses.length - 1)];
            if (status === 200) return new Response(streamOf(sse({ type: 'message_stop' })), { status: 200 });
            return new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `ma clé ${KEY}` } }), { status, headers: { 'retry-after': '1' } });
        }) as unknown as typeof fetch;
        return { a: createAnthropicAdapter({ fetchImpl, sleep: async (ms) => { waits.push(ms); } }), calls: () => n };
    };

    test('529 puis succès : rejoué avec attente ; 429 et 5xx de même', async () => {
        for (const first of [529, 429, 503]) {
            const waits: number[] = [];
            const { a, calls } = adapter([first, 200], waits);
            const ev = await collect(a.createCompletion(params()));
            expect(ev[ev.length - 1]).toEqual({ type: 'done', finishReason: 'stop' });
            expect(calls()).toBe(2);
            expect(waits).toEqual([1000]);
        }
    });

    test('toujours en échec : 3 essais, puis erreur sans texte du fournisseur ni clé', async () => {
        const { a, calls } = adapter([529]);
        const err = await collect(a.createCompletion(params())).catch((e) => e);
        expect(err).toBeInstanceOf(AnthropicApiError);
        expect(calls()).toBe(3);
        expect(err.message).not.toContain(KEY);
        expect(err.message).toBe('Provider IA en erreur (529, overloaded_error)');
    });

    test('401 et 400 : jamais rejoués', async () => {
        for (const status of [401, 400, 404]) {
            const { a, calls } = adapter([status]);
            const err = await collect(a.createCompletion(params())).catch((e) => e);
            expect(err.retryable).toBe(false);
            expect(calls()).toBe(1);
        }
    });
});

describe('revue sécurité L17-anthropic (m3) et raisonnement signé', () => {
    test('error.type : liste fermée, jamais le texte du fournisseur — échoue sans safeErrorType', async () => {
        const fetchImpl = (async () => new Response(JSON.stringify({ error: { type: `sk-ant-RECOPIE-${KEY}` } }), { status: 400 })) as unknown as typeof fetch;
        const err = await collect(createAnthropicAdapter({ fetchImpl, sleep: async () => {} }).createCompletion(params())).catch((e) => e);
        expect(err).toBeInstanceOf(AnthropicApiError);
        expect(err.errorType).toBe('unknown');
        expect(err.message).not.toContain(KEY);
        const ok = (async () => new Response(JSON.stringify({ error: { type: 'authentication_error' } }), { status: 401 })) as unknown as typeof fetch;
        const e2 = await collect(createAnthropicAdapter({ fetchImpl: ok }).createCompletion(params())).catch((e) => e);
        expect(e2.errorType).toBe('authentication_error');
    });

    test('tampon SSE borné : une ligne sans fin au-delà de 1 Mio est refusée — échoue sans la borne', async () => {
        const huge = `data: ${'x'.repeat(2 * 1024 * 1024)}`;
        const fetchImpl = (async () => new Response(streamOf(huge, 64 * 1024), { status: 200 })) as unknown as typeof fetch;
        const err = await collect(createAnthropicAdapter({ fetchImpl }).createCompletion(params())).catch((e) => e);
        expect(err).toBeInstanceOf(AnthropicApiError);
        expect(err.errorType).toBe('stream_too_large');
    });

    test('blocs thinking signés du tour d\'outils renvoyés tels quels avant le tool_use — échoue sans la conservation', async () => {
        const fetchImpl = (async () => new Response(streamOf(sse(
            { type: 'message_start', message: { usage: { input_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'je vois' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG-OPAQUE==' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'ENC' } },
            { type: 'content_block_stop', index: 1 },
            { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_SIGTEST', name: 'list_spaces' } },
            { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{}' } },
            { type: 'content_block_stop', index: 2 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
            { type: 'message_stop' },
        )), { status: 200 })) as unknown as typeof fetch;
        await collect(createAnthropicAdapter({ fetchImpl }).createCompletion(params()));
        const wire = toAnthropicMessages([
            msg({ role: 'user', content: 'a' }),
            msg({ role: 'assistant', toolCalls: [{ id: 'toolu_SIGTEST', name: 'list_spaces', arguments: {}, category: 'server', mutating: false, status: 'done' }] }),
        ]);
        const blocks = wire[1].content as any[];
        expect(blocks[0]).toEqual({ type: 'thinking', thinking: 'je vois', signature: 'SIG-OPAQUE==' });
        expect(blocks[1]).toEqual({ type: 'redacted_thinking', data: 'ENC' });
        expect(blocks[2].type).toBe('tool_use');
        const other = toAnthropicMessages([msg({ role: 'assistant', toolCalls: [{ id: 'toolu_AUTRE', name: 'n', arguments: {}, category: 'server', mutating: false, status: 'done' }] })]);
        expect((other[0].content as any[])).toHaveLength(1);
    });
});
