import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { canonicalPqSignKey, isPqSignKey, pqVerify, type PqSignAlg } from '../../../src/utils/pqSig.js';

/**
 * E2EE v5 (P0) : vérification ML-DSA de l'API rejouée sur les fixtures croisées.
 *   - pq-v5.json : produit par synco_app (generate-pq.ts), copie À L'IDENTIQUE de
 *     synco_ai_runtime/crates/synco-e2ee/tests/vectors/pq-v5.json (comparée si la crate est présente) ;
 *   - pq-from-rust.json : produit par la crate (examples/emit_pq_vectors.rs), copie de
 *     synco_app/scripts/e2ee-vectors/pq-from-rust.json.
 * L'API ne vérifie que les signatures et les formes canoniques des clés de signature.
 */

const HERE = new URL('.', import.meta.url).pathname;
const crateDir = [process.env.SYNCO_E2EE_VECTORS_DIR, join(HERE, '../../../../synco_ai_runtime/crates/synco-e2ee/tests/vectors')]
    .find((d): d is string => !!d && existsSync(join(d, 'pq-v5.json')));
const read = (file: string) => JSON.parse(readFileSync(join(HERE, file), 'utf8'));
const h = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));

const fromTs = read('pq-v5.json');
const fromRust = read('pq-from-rust.json');

describe('ML-DSA (v5) — pq-v5.json, produit par synco_app', () => {
    test(`pq-v5.json = copie de la crate${crateDir ? '' : ' (crate absente : non comparé)'}`, () => {
        if (!crateDir) return;
        expect(readFileSync(join(HERE, 'pq-v5.json'), 'utf8')).toBe(readFileSync(join(crateDir, 'pq-v5.json'), 'utf8'));
    });

    for (const c of fromTs.signatures) {
        test(`signature : ${c.name}`, () => {
            const pk = c.alg === 'ML-DSA-87' ? fromTs.keys.mlDsa87PublicKey : fromTs.keys.mlDsa44PublicKey;
            const run = () => pqVerify(pk, h(c.signatureHex), h(c.verifyMessageHex), c.verifyDomain, c.expected as PqSignAlg | undefined);
            if (c.expect === 'key_invalid') expect(run).toThrow();
            else expect(run()).toBe(c.expect === 'true');
        });
    }

    for (const c of fromTs.canonicalKeys.filter((k: { kind: string }) => k.kind === 'sign')) {
        test(`forme canonique : ${c.name}`, () => {
            if (c.expect === 'ok') expect(canonicalPqSignKey(c.input)).toBe(c.canonical);
            else expect(() => canonicalPqSignKey(c.input)).toThrow();
        });
    }

    test('type de clé de signature', () => {
        expect(isPqSignKey(fromTs.keys.mlDsa87PublicKey)).toBe(true);
        expect(isPqSignKey(fromTs.keys.mlDsa44PublicKey)).toBe(true);
        expect(isPqSignKey('{"crv":"P-256","kty":"EC","x":"a","y":"b"}')).toBe(false);
        expect(() => isPqSignKey('{"kty":"AKP","alg":"ML-DSA-65","pub":"AA"}')).toThrow();
        expect(() => isPqSignKey(fromTs.keys.kemPublicKey)).toThrow();
    });
});

describe('ML-DSA (v5) — pq-from-rust.json, produit par synco-e2ee', () => {
    for (const c of fromRust.signatures) {
        test(`signature : ${c.name}`, () => {
            expect(pqVerify(c.publicKey, h(c.signatureHex), h(c.messageHex), c.domain, c.alg)).toBe(true);
            expect(pqVerify(c.publicKey, h(c.signatureHex), h(c.messageHex), 'synco-e5-autre', c.alg)).toBe(false);
            const other: PqSignAlg = c.alg === 'ML-DSA-87' ? 'ML-DSA-44' : 'ML-DSA-87';
            expect(() => pqVerify(c.publicKey, h(c.signatureHex), h(c.messageHex), c.domain, other)).toThrow();
        });
    }
});
