import { describe, expect, test } from 'bun:test';
import {
    canChangeEncryptionScheme,
    checkLegacyPatch,
    checkSwitchToRuntime,
    inboxTransition,
    serverRegimeRefusal,
} from './conversationState.js';
import { checkEntryKind, isGcm1 } from './conversationValidation.js';
import { gcm1, sre1 } from './conversationFixtures.js';

// Règles pures de 08, 03 §2, §6.3 et 07 §4 (encryptionScheme ne régresse jamais).

describe('encryptionScheme ne régresse jamais (invariant 00 §4)', () => {
    test.each([
        [null, 'gateway-aes-gcm-v1', false, true],
        [null, 'conv-gcm1-v1', false, true],
        [null, 'inconnu', false, false],
        ['gateway-aes-gcm-v1', 'conv-gcm1-v1', true, true],
        ['gateway-aes-gcm-v1', 'conv-gcm1-v1', false, false],
        ['gateway-aes-gcm-v1', null, true, false],
        ['conv-gcm1-v1', 'gateway-aes-gcm-v1', true, false],
        ['conv-gcm1-v1', null, true, false],
        ['conv-gcm1-v1', 'conv-gcm1-v1', false, true],
    ] as const)('%s → %s (bascule : %s) = %s', (from, to, viaSwitch, expected) => {
        expect(canChangeEncryptionScheme(from, to, viaSwitch)).toBe(expected);
    });
});

describe('PATCH historique (aiSessions.ts)', () => {
    const runtime = { regime: 'runtime', encryptionScheme: 'conv-gcm1-v1', status: 'running' };
    const legacy = { regime: null, encryptionScheme: null, status: 'idle' };

    test('régime runtime : messages, status, pendingToolCall refusés (409 runtime_owned), titre accepté', () => {
        expect(checkLegacyPatch(runtime, { messages: [] })).toEqual({ status: 409, error: 'runtime_owned' });
        expect(checkLegacyPatch(runtime, { status: 'idle' })).toEqual({ status: 409, error: 'runtime_owned' });
        expect(checkLegacyPatch(runtime, { pendingToolCall: null })).toEqual({ status: 409, error: 'runtime_owned' });
        expect(checkLegacyPatch(runtime, { title: gcm1('t') })).toBeNull();
    });

    test('conversations anciennes : comportement inchangé (passerelle et server)', () => {
        expect(checkLegacyPatch(legacy, { messages: [], status: 'awaiting_confirmation', pendingToolCall: {} })).toBeNull();
        expect(checkLegacyPatch(legacy, { encryptionScheme: 'gateway-aes-gcm-v1' })).toBeNull();
        const gw = { regime: null, encryptionScheme: 'gateway-aes-gcm-v1', status: 'idle' };
        expect(checkLegacyPatch(gw, { encryptionScheme: null })?.status).toBe(400);
        expect(checkLegacyPatch(gw, { encryptionScheme: 'something-else' })?.status).toBe(400);
        expect(checkLegacyPatch(gw, { encryptionScheme: 'conv-gcm1-v1' })?.status).toBe(400);
        expect(checkLegacyPatch(gw, { encryptionScheme: 'gateway-aes-gcm-v1', messages: [] })).toBeNull();
        expect(checkLegacyPatch(legacy, { encryptionScheme: 'inconnu' })?.status).toBe(400);
    });

    test('le régime server ne reprend jamais une conversation runtime ou conv-gcm1-v1 (D7)', () => {
        expect(serverRegimeRefusal(legacy)).toBeNull();
        expect(serverRegimeRefusal({ regime: 'server', encryptionScheme: null, status: 'awaiting_confirmation' })).toBeNull();
        expect(serverRegimeRefusal(runtime)).toBe('runtime_owned');
        expect(serverRegimeRefusal({ regime: 'client', encryptionScheme: 'conv-gcm1-v1', status: 'idle' })).toBe('runtime_owned');
    });
});

describe('transitions (08 §2)', () => {
    test('bascule refusée en attente du régime server, ou déjà runtime', () => {
        expect(checkSwitchToRuntime({ regime: null, encryptionScheme: null, status: 'awaiting_client_tool' })).toBe('session_busy');
        expect(checkSwitchToRuntime({ regime: 'runtime', encryptionScheme: 'conv-gcm1-v1', status: 'idle' })).toBe('already_runtime');
        expect(checkSwitchToRuntime({ regime: 'client', encryptionScheme: 'conv-gcm1-v1', status: 'idle' })).toBeNull();
    });

    test.each([
        ['idle', 'message', 'queued'], ['failed', 'message', 'queued'], ['cancelled', 'message', 'queued'],
        ['awaiting_key', 'message', 'queued'], ['running', 'message', null], ['queued', 'message', null],
        ['awaiting_confirmation', 'confirm', 'queued'], ['idle', 'confirm', null],
        ['awaiting_user', 'answer', 'queued'], ['awaiting_user', 'upload', 'queued'], ['awaiting_confirmation', 'answer', null],
        ['queued', 'cancel', 'cancelled'], ['awaiting_key', 'cancel', 'cancelled'], ['running', 'cancel', null], ['idle', 'cancel', null],
    ] as const)('%s + %s → %s', (status, kind, expected) => {
        expect(inboxTransition(status, kind)).toBe(expected);
    });
});

describe('formats', () => {
    test('gcm1 et liste blanche des entrées', () => {
        expect(isGcm1(gcm1('a'))).toBe(true);
        expect(isGcm1('gcm1:court')).toBe(false);
        expect(isGcm1('Bonjour')).toBe(false);
        const e = (kind: string, ref: string, version = 1) => checkEntryKind({ kind, ref, version, ciphertext: sre1() });
        expect(e('thread', 't1')).not.toBeNull();
        expect(e('space', 's1', 3)).not.toBeNull();
        // Rotation des clés (14 §7) : une clé de salon a une version ≥ 1 ; la CK reste en version 1.
        expect(e('thread', 't1', 2)).not.toBeNull();
        expect(e('thread', 't1', 0)).toBeNull();
        expect(e('thread', 't1', 1.5)).toBeNull();
        expect(e('conv', 'c1', 2)).toBeNull();
        expect(e('thread', 'a|b')).toBeNull();
        expect(e('thread', 'a:b')).toBeNull();
        for (const k of ['org', 'ai', 'dm', 'support', 'identity']) expect(e(k, 'x')).toBeNull();
    });
});
