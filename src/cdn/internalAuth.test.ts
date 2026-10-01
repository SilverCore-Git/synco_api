import { describe, expect, test } from 'bun:test';
import { signInternal, verifyInternal } from './internalAuth.js';

const secret = Buffer.from('ab'.repeat(32), 'hex');
const PATH = '/internal/cdn/uploads/6f1c1f3e-1c1a-4a70-9d1f-1b1c1d1e1f20/complete';
const BODY = Buffer.from('{"tid":"6f1c1f3e-1c1a-4a70-9d1f-1b1c1d1e1f20"}');
const TS = 1_759_230_000;

describe('HMAC interne API ↔ CDN', () => {
    test('vecteur partagé avec synco_cdn (internal_auth.rs, shared_vector)', () => {
        expect(signInternal(secret, 'POST', PATH, TS, BODY))
            .toBe('b1e12b4f12e8a7520abb8855452e36d2678e15f580c63e7de7f652e253e3ba51');
    });

    test('vérification', () => {
        const sig = signInternal(secret, 'POST', PATH, TS, BODY);
        expect(verifyInternal(secret, 'POST', PATH, String(TS), sig, BODY, TS + 60)).toBe(true);
        expect(verifyInternal(secret, 'POST', PATH, String(TS), sig, BODY, TS + 61)).toBe(false);
        expect(verifyInternal(secret, 'POST', PATH, String(TS), sig, Buffer.from('{}'), TS)).toBe(false);
        expect(verifyInternal(secret, 'POST', `${PATH}x`, String(TS), sig, BODY, TS)).toBe(false);
        expect(verifyInternal(secret, 'DELETE', PATH, String(TS), sig, BODY, TS)).toBe(false);
        expect(verifyInternal(secret, 'POST', PATH, undefined, sig, BODY, TS)).toBe(false);
        expect(verifyInternal(secret, 'POST', PATH, String(TS), 'zz', BODY, TS)).toBe(false);
        expect(verifyInternal(secret, 'POST', PATH, '1e9', sig, BODY, TS)).toBe(false);
        expect(verifyInternal(Buffer.from('cd'.repeat(32), 'hex'), 'POST', PATH, String(TS), sig, BODY, TS)).toBe(false);
    });
});
