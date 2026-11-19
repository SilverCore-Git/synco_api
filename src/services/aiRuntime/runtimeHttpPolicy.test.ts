import { describe, expect, test } from 'bun:test';
import { isAiRuntimeUserApiPath, isRuntimeChannelPath, runtimeChannelLogPath } from './runtimeHttpPolicy.js';

describe('journaux du canal (04 §7)', () => {
    test('gabarit sans identifiant ni requête', () => {
        expect(runtimeChannelLogPath('/api/runtime/v1/conversations/0f0e0d0c-0b0a-4908-8706-050403020100/transcript')).toBe('/api/runtime/v1/conversations/:id/transcript');
        expect(runtimeChannelLogPath('/api/runtime/v1/delegations/abc/entries?after=c1&limit=500')).toBe('/api/runtime/v1/delegations/:id/entries');
        expect(runtimeChannelLogPath('/api/runtime/v1/conversations/s1/tools/create_task/execute')).toBe('/api/runtime/v1/conversations/:id/tools/:id/execute');
        expect(runtimeChannelLogPath('/api/runtime/v1/users/u-1/sign-key')).toBe('/api/runtime/v1/users/:id/sign-key');
        expect(runtimeChannelLogPath('/api/runtime/v1/register')).toBe('/api/runtime/v1/register');
        expect(runtimeChannelLogPath('/api/runtime/v1/secret-inconnu')).toBe('/api/runtime/v1/:id');
    });

    test('détection du préfixe', () => {
        expect(isRuntimeChannelPath('/api/runtime/v1/register')).toBe(true);
        expect(isRuntimeChannelPath('/api/runtime/v10/x')).toBe(false);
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
