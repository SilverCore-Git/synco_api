import { describe, expect, test } from 'bun:test';
import { isKeyUpgrade, parseRuntimeKeyPair, runtimeFingerprintOf } from '../../../src/services/aiRuntime/runtimeFormats.js';
import { runtimeCertBytes, validateRuntimeCertificate } from '../../../src/services/aiRuntime/runtimeRegistry.js';
import { rt1EnvelopeBytes, rtSignatureSchema, verifyRt1Envelope } from '../../../src/services/aiRuntime/conversationE2ee.js';
import { readVector, sameAsCrate } from './vectors.test.js';

/**
 * E2EE v5 (P3) : runtime v2 (D37-D44), vecteurs produits par la crate
 * (examples/emit_runtime_v2_vectors.rs), copie À L'IDENTIQUE de
 * synco_ai_runtime/crates/synco-e2ee/tests/vectors/runtime-v2-from-rust.json.
 */

type Jwk = Record<string, string>;
interface RuntimeV2Vectors {
    runtime: { runtimeId: string; keys: { sig: string; kex: Jwk; csk: Jwk }; fprInput: string; fprHex: string };
    rt1: { ctx: string; version: number; commitment: string; delegationId: string; bytes: string; signature: string };
    certificate: {
        orgId: string; url: string; adminId: string; issuedAt: number; serial: number; certBytes: string;
        adminV5: { signature: string }; adminV4: { signature: string };
    };
}

const v = readVector<RuntimeV2Vectors>('runtime-v2-from-rust.json');
const NOW = v.certificate.issuedAt + 60;

const certJson = (signature: string, over: Record<string, unknown> = {}) => ({
    v: 2, orgId: v.certificate.orgId, runtimeId: v.runtime.runtimeId, url: v.certificate.url,
    keys: v.runtime.keys, adminId: v.certificate.adminId, issuedAt: v.certificate.issuedAt,
    serial: v.certificate.serial, signature, ...over,
});
const expected = { orgId: v.certificate.orgId, adminId: v.certificate.adminId, nowSecs: NOW };

describe('runtime v2 — certificat et empreinte (D37, D38)', () => {
    sameAsCrate('runtime-v2-from-rust.json');

    test('empreinte v2 identique à la crate', () => {
        const pair = parseRuntimeKeyPair(v.runtime.keys.kex, v.runtime.keys.csk);
        expect(pair?.gen).toBe(2);
        expect(`synco-rt-fpr-v2|${v.runtime.runtimeId}|${v.runtime.keys.sig}|${pair!.kex}|${pair!.csk}`).toBe(v.runtime.fprInput);
        expect(runtimeFingerprintOf(v.runtime.runtimeId, v.runtime.keys.sig, pair!)).toBe(v.runtime.fprHex);
    });

    test('certificat v2 signé ML-DSA-87 (admin v5) ou ECDSA (admin v4) : accepté, octets de la crate', () => {
        for (const sig of [v.certificate.adminV5.signature, v.certificate.adminV4.signature]) {
            const r = validateRuntimeCertificate(certJson(sig), expected);
            expect(r.ok).toBe(true);
            if (r.ok) expect(runtimeCertBytes(r.cert)).toBe(v.certificate.certBytes);
        }
    });

    test('génération mêlée ou annoncée à tort : refusée', () => {
        const sig = v.certificate.adminV5.signature;
        const ec = { crv: 'P-256', kty: 'EC', x: 'TdT01kyAO7rL64LbSukyPkUWiVMh_aGGKQzrKZth8cg', y: 'oflyHz1uzsiw_uyyiEI_4MhYjm0pgqztI_2lWnV1n5A' };
        expect(validateRuntimeCertificate(certJson(sig, { v: 1 }), expected).ok).toBe(false);
        expect(validateRuntimeCertificate(certJson(sig, { v: 3 }), expected).ok).toBe(false);
        expect(validateRuntimeCertificate(certJson(sig, { keys: { ...v.runtime.keys, kex: ec } }), expected).ok).toBe(false);
        expect(validateRuntimeCertificate(certJson(sig, { keys: { ...v.runtime.keys, kex: v.runtime.keys.csk, csk: v.runtime.keys.kex } }), expected).ok).toBe(false);
        expect(validateRuntimeCertificate(certJson(sig, { keys: { ...v.runtime.keys, csk: { ...v.runtime.keys.csk, d: 'x' } } }), expected).ok).toBe(false);
        expect(validateRuntimeCertificate(certJson('AAAA'), expected).ok).toBe(false);
    });

    test('mise à niveau des clés : EC → AKP seulement, même clé sig (D38)', () => {
        const pair = parseRuntimeKeyPair(v.runtime.keys.kex, v.runtime.keys.csk)!;
        const ecKey = '{"crv":"P-256","kty":"EC","x":"a","y":"b"}';
        const ecKey2 = '{"crv":"P-256","kty":"EC","x":"c","y":"d"}';
        const sig = v.runtime.keys.sig;
        const v1 = { sigPublicKey: sig, kexPublicKey: ecKey, cskPublicKey: ecKey2 };
        const v2 = { sigPublicKey: sig, kexPublicKey: pair.kex, cskPublicKey: pair.csk };
        expect(isKeyUpgrade(v1, v2)).toBe(true);
        expect(isKeyUpgrade(v2, v1)).toBe(false);
        expect(isKeyUpgrade(v2, v2)).toBe(false);
        expect(isKeyUpgrade(v1, { ...v2, sigPublicKey: 'autre' })).toBe(false);
    });
});

describe('runtime v2 — enveloppe rt1 signée ML-DSA-87 (D42)', () => {
    const r = v.rt1;
    const csk = JSON.stringify(v.runtime.keys.csk);

    test('octets et signature de la crate vérifiés (domaine synco-e5-rt-entry)', () => {
        expect(rt1EnvelopeBytes(r.ctx, r.version, r.commitment, r.delegationId)).toBe(r.bytes);
        expect(rtSignatureSchema.safeParse(r.signature).success).toBe(true);
        expect(verifyRt1Envelope(csk, r.bytes, r.signature)).toBe(true);
        expect(verifyRt1Envelope(v.runtime.keys.csk, r.bytes, r.signature)).toBe(true);
    });

    test('autres octets, signature ECDSA ou clé EC : refusés', () => {
        expect(verifyRt1Envelope(csk, r.bytes.replace('|1|', '|2|'), r.signature)).toBe(false);
        expect(verifyRt1Envelope(csk, r.bytes, v.certificate.adminV4.signature)).toBe(false);
        expect(verifyRt1Envelope(csk, r.bytes, 'AAAA')).toBe(false);
        expect(verifyRt1Envelope(JSON.stringify(v.runtime.keys.kex), r.bytes, r.signature)).toBe(false);
        expect(rtSignatureSchema.safeParse(r.signature + 'A').success).toBe(false);
    });
});
