import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { applyLegacyPatch } from './conversationLegacyPatch.js';
import { encMessage, gcm1 } from './conversationFixtures.js';

// I1 : PATCH historique conditionné à l'état lu (course PATCH local / bascule vers le runtime).

let fake: FakeDb;

const read = (id: string) => {
    const r = fake.rows('aiChatSession').find((s) => s.id === id)!;
    return { id, regime: r.regime as string | null, encryptionScheme: r.encryptionScheme as string | null, status: String(r.status) };
};

beforeEach(() => {
    fake = new FakeDb();
    fake.seed('aiChatSession', { id: 's', userId: 'u', orgId: 'o', messages: '[]', rev: 0 });
});

describe('PATCH historique conditionné', () => {
    test('ancienne conversation : écriture acceptée, rev incrémentée quand l’état change', async () => {
        const r = await applyLegacyPatch(fake.asDb(), read('s'), { messages: [{ id: 'm' }], status: 'awaiting_confirmation', pendingToolCall: { id: 'c' } });
        expect(r).toEqual({ ok: true });
        expect(fake.rows('aiChatSession')[0]).toMatchObject({ status: 'awaiting_confirmation', rev: 1, pendingToolCall: { id: 'c' } });
        expect(await applyLegacyPatch(fake.asDb(), read('s'), { title: 'titre' })).toEqual({ ok: true });
        expect(fake.rows('aiChatSession')[0].rev).toBe(1);
    });

    test('course : lu en local, basculé vers le runtime avant l’écriture → 409, rien écrasé', async () => {
        const stale = read('s');
        Object.assign(fake.rows('aiChatSession')[0], {
            regime: 'runtime', encryptionScheme: 'conv-gcm1-v1', messages: JSON.stringify([encMessage('m1')]), rev: 1, status: 'idle',
        });
        const r = await applyLegacyPatch(fake.asDb(), stale, { messages: [{ id: 'x', content: 'clair' }], status: 'awaiting_client_tool', encryptionScheme: 'gateway-aes-gcm-v1' });
        expect(r).toEqual({ ok: false, status: 409, error: 'runtime_owned' });
        expect(fake.rows('aiChatSession')[0]).toMatchObject({ regime: 'runtime', encryptionScheme: 'conv-gcm1-v1', rev: 1, status: 'idle' });
        expect(JSON.parse(String(fake.rows('aiChatSession')[0].messages))).toEqual([encMessage('m1')]);
    });

    test('course : schéma posé par un autre appareil après la lecture → 409, schéma conservé', async () => {
        const stale = read('s');
        fake.rows('aiChatSession')[0].encryptionScheme = 'gateway-aes-gcm-v1';
        const r = await applyLegacyPatch(fake.asDb(), stale, { title: gcm1('t'), encryptionScheme: 'conv-gcm1-v1' });
        expect(r).toEqual({ ok: false, status: 409, error: 'session_conflict' });
        expect(fake.rows('aiChatSession')[0].encryptionScheme).toBe('gateway-aes-gcm-v1');
    });

    test('conv-gcm1-v1 hors régime runtime : jamais de clair (M3)', async () => {
        Object.assign(fake.rows('aiChatSession')[0], { regime: 'client', encryptionScheme: 'conv-gcm1-v1' });
        expect(await applyLegacyPatch(fake.asDb(), read('s'), { messages: [{ id: 'x', role: 'user', content: 'clair', createdAt: 'x' }] }))
            .toMatchObject({ ok: false, status: 400 });
        expect(await applyLegacyPatch(fake.asDb(), read('s'), { title: 'clair' })).toMatchObject({ ok: false, status: 400 });
        expect(await applyLegacyPatch(fake.asDb(), read('s'), { messages: [encMessage('m1')], title: gcm1('t') })).toEqual({ ok: true });
    });
});
