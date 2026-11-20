import { describe, expect, test } from 'bun:test';
import { clientAddressBehindProxies, isAiRuntimeUserApiPath, isRuntimeChannelPath, runtimeChannelLogPath, trustProxyHopsFromEnv } from './runtimeHttpPolicy.js';

describe('journaux du canal (04 §7)', () => {
    test('gabarit sans identifiant ni requête', () => {
        expect(runtimeChannelLogPath('/api/runtime/v1/conversations/0f0e0d0c-0b0a-4908-8706-050403020100/transcript')).toBe('/api/runtime/v1/conversations/:id/transcript');
        expect(runtimeChannelLogPath('/api/runtime/v1/delegations/abc/entries?after=c1&limit=500')).toBe('/api/runtime/v1/delegations/:id/entries');
        expect(runtimeChannelLogPath('/api/runtime/v1/e2ee/threads/cm3thread0001/key-envelope')).toBe('/api/runtime/v1/e2ee/threads/:id/key-envelope');
        expect(runtimeChannelLogPath('/api/runtime/v1/conversations/s1/tools/create_task/execute')).toBe('/api/runtime/v1/conversations/:id/tools/:id/execute');
        expect(runtimeChannelLogPath('/api/runtime/v1/users/u-1/sign-key')).toBe('/api/runtime/v1/users/:id/sign-key');
        expect(runtimeChannelLogPath('/api/runtime/v1/register')).toBe('/api/runtime/v1/register');
        expect(runtimeChannelLogPath('/api/runtime/v1/secret-inconnu')).toBe('/api/runtime/v1/:id');
    });

    test('détection du préfixe', () => {
        expect(isRuntimeChannelPath('/api/runtime/v1/register')).toBe(true);
        expect(isRuntimeChannelPath('/api/runtime/v10/x')).toBe(false);
        // Casse quelconque, comme le routage Express (relecture M5).
        expect(isRuntimeChannelPath('/API/Runtime/V1/conversations/s1/push')).toBe(true);
        expect(runtimeChannelLogPath('/API/Runtime/V1/Conversations/sess-42/Push')).toBe('/api/runtime/v1/conversations/:id/push');
        expect(isRuntimeChannelPath('/api/orgs/o/ai/runtime')).toBe(false);
    });
});

describe('aiLimiter : routes utilisateur du mode runtime', () => {
    test('reconnues', () => {
        for (const p of ['/runtime', '/runtime/', '/runtime/delegations', '/runtime/delegations/current/missing', '/runtime/delegations/d1/entries',
            '/gateway-ticket', '/sessions/s1/runtime-ticket', '/sessions/s1/switch-to-runtime', '/sessions/s1/switch-to-local', '/sessions/s1/inbox', '/sessions/s1/key']) {
            expect({ p, ok: isAiRuntimeUserApiPath(p) }).toEqual({ p, ok: true });
        }
    });

    test('le chat et les autres routes IA gardent le quota de 30 / min', () => {
        for (const p of ['/chat', '/chat/s1/tool-result', '/proxy', '/tools/list_members/execute', '/sessions', '/sessions/s1', '/runtimeX', '/sessions/s1/key/x']) {
            expect({ p, ok: isAiRuntimeUserApiPath(p) }).toEqual({ p, ok: false });
        }
    });
});

describe('adresse du client hors Express (trust proxy N, relecture I2)', () => {
    test('même règle que proxy-addr avec une confiance numérique', () => {
        expect(clientAddressBehindProxies('10.0.0.2', undefined, 1)).toBe('10.0.0.2');
        expect(clientAddressBehindProxies('10.0.0.2', '203.0.113.9', 1)).toBe('203.0.113.9');
        // Un client qui falsifie X-Forwarded-For : le proxy ajoute la vraie adresse à droite.
        expect(clientAddressBehindProxies('10.0.0.2', '1.2.3.4, 203.0.113.9', 1)).toBe('203.0.113.9');
        expect(clientAddressBehindProxies('10.0.0.2', '1.2.3.4, 203.0.113.9, 10.0.0.1', 2)).toBe('203.0.113.9');
        expect(clientAddressBehindProxies('10.0.0.2', '203.0.113.9', 0)).toBe('10.0.0.2');
        expect(clientAddressBehindProxies('10.0.0.2', ['1.2.3.4', '203.0.113.9'], 5)).toBe('1.2.3.4');
    });

    test('TRUST_PROXY_HOPS', () => {
        expect(trustProxyHopsFromEnv({ TRUST_PROXY_HOPS: '1' })).toBe(1);
        expect(trustProxyHopsFromEnv({})).toBe(0);
        expect(trustProxyHopsFromEnv({ TRUST_PROXY_HOPS: 'x' })).toBe(0);
    });
});
