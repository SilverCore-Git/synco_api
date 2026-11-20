import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { rt1EnvelopeBytes, verifyRt1Envelope } from '../../../src/services/aiRuntime/conversationE2ee.js';
import { canonicalRuntimeUrl, isCanonicalRuntimeUrl } from '../../../src/services/aiRuntime/runtimeFormats.js';
import { validateRuntimeCertificate } from '../../../src/services/aiRuntime/runtimeRegistry.js';
import { isRuntimeDevHttpUrlAllowed } from '../../../src/services/aiRuntime/runtimeConfig.js';

/**
 * Vecteurs de la crate `synco-e2ee` (synco_ai_runtime/crates/synco-e2ee/tests/vectors/), copiés À
 * L'IDENTIQUE dans ce dossier (L03c) et rejoués contre l'implémentation de l'API :
 *   - rt1-envelope.json : octets et signature de l'enveloppe rt1 (03 §10), vérifiés par
 *     `POST /api/runtime/v1/e2ee/threads/:threadId/key-envelope` (00 §6 Q11 = B) ;
 *   - runtime-identity.json (`urlCases`) : URL canonique du runtime (01 §3, 00 §6 Q12 = A) ;
 *   - runtime-cert.json (`storedJson`) : forme stockée du certificat, pour la règle d'URL au dépôt.
 * Si le dépôt de la crate est présent à côté de synco_api (ou désigné par SYNCO_E2EE_VECTORS_DIR), la
 * copie doit lui être identique (sinon : recopier les fichiers, la crate fait foi).
 */

const HERE = new URL('.', import.meta.url).pathname;
// Dépôt voisin (synco_api et synco_ai_runtime dans le même dossier), ou SYNCO_E2EE_VECTORS_DIR (worktree).
const crateDir = [process.env.SYNCO_E2EE_VECTORS_DIR, join(HERE, '../../../../synco_ai_runtime/crates/synco-e2ee/tests/vectors')]
    .find((d): d is string => !!d && existsSync(d));

export const readVector = <T>(file: string): T => JSON.parse(readFileSync(join(HERE, file), 'utf8')) as T;

export function sameAsCrate(file: string): void {
    test(`${file} = copie de la crate${crateDir ? '' : ' (crate absente : non comparé)'}`, () => {
        if (!crateDir) return;
        expect(readFileSync(join(HERE, file), 'utf8')).toBe(readFileSync(join(crateDir, file), 'utf8'));
    });
}

interface Rt1Case {
    name: string;
    ctx: string;
    version: number;
    delegationId: string;
    commitment: string;
    signature: string;
    verifyKey: string;
    expect: string;
}

interface Rt1Vectors {
    csk: string;
    ctx: string;
    version: number;
    delegationId: string;
    commitment: string;
    bytes: string;
    signature: string;
    cases: Rt1Case[];
}

describe('enveloppe rt1 (03 §10) — vecteurs de la crate', () => {
    sameAsCrate('rt1-envelope.json');
    const v = readVector<Rt1Vectors>('rt1-envelope.json');

    test('octets signés identiques à la crate', () => {
        expect(rt1EnvelopeBytes(v.ctx, v.version, v.commitment, v.delegationId)).toBe(v.bytes);
    });

    test('signature de référence vérifiée avec la clé csk', () => {
        expect(verifyRt1Envelope(v.csk, v.bytes, v.signature)).toBe(true);
    });

    // L'API vérifie la SIGNATURE (elle n'a pas la clé du salon, le client vérifie `commitment`) : un
    // cas est accepté par l'API ssi la signature couvre ses octets avec sa clé de vérification.
    for (const c of v.cases) {
        const apiAccepts = c.expect === 'ok' || c.name === "commitment d'une autre clé";
        test(`${c.name} → ${apiAccepts ? 'acceptée' : 'refusée'} par l'API`, () => {
            const bytes = rt1EnvelopeBytes(c.ctx, c.version, c.commitment, c.delegationId);
            expect(verifyRt1Envelope(c.verifyKey, bytes, c.signature)).toBe(apiAccepts);
        });
    }

    test('signature en base64 NON canonique (bits de fin non nuls, mêmes octets) → refusée comme par la crate', () => {
        const last = v.signature[v.signature.length - 3];
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        const variant = alphabet[alphabet.indexOf(last) + 1];
        const altered = `${v.signature.slice(0, -3)}${variant}==`;
        expect(Buffer.from(altered, 'base64').equals(Buffer.from(v.signature, 'base64'))).toBe(true);
        expect(verifyRt1Envelope(v.csk, v.bytes, altered)).toBe(false);
    });

    test('clé illisible ou signature de mauvaise longueur → refusée', () => {
        expect(verifyRt1Envelope('{', v.bytes, v.signature)).toBe(false);
        expect(verifyRt1Envelope({ kty: 'EC' }, v.bytes, v.signature)).toBe(false);
        expect(verifyRt1Envelope(v.csk, v.bytes, Buffer.alloc(63).toString('base64'))).toBe(false);
    });
});

interface UrlCase {
    name: string;
    input: string;
    allowDevHttp: boolean;
    expect: 'ok' | 'url_invalid';
    canonical: string | null;
}

describe('URL canonique du runtime (01 §3, Q12 = A) — urlCases de la crate', () => {
    sameAsCrate('runtime-identity.json');
    const { urlCases } = readVector<{ urlCases: UrlCase[] }>('runtime-identity.json');

    test('au moins les cas d’écart relevés en Q12 sont couverts par la crate', () => {
        expect(urlCases.map((c) => c.name)).toEqual(expect.arrayContaining(['IPv6', '// dans le chemin', 'http://localhost avec drapeau']));
    });

    for (const c of urlCases) {
        test(`${c.name} → ${c.expect}`, () => {
            const got = canonicalRuntimeUrl(c.input, { allowDevHttp: c.allowDevHttp });
            expect(got).toBe(c.expect === 'ok' ? c.canonical : null);
            // Une forme canonique est stable (check_canonical_url).
            if (got) expect(isCanonicalRuntimeUrl(got, { allowDevHttp: c.allowDevHttp })).toBe(true);
        });
    }

    // Cas propres à l'API (écarts de l'ancienne règle WHATWG, 01 §3) et à runtimeCert.ts (synco_app).
    const extra: Array<[string, string, boolean, string | null]> = [
        ['_ dans l’hôte', 'https://run_time.example.com', false, null],
        ['IPv6 sans port', 'https://[::1]', false, null],
        ['ponctuation de chemin admise par WHATWG', "https://runtime.example.com/a!$&'()*+,;=:b", false, null],
        ['point final de l’hôte', 'https://runtime.example.com.', false, null],
        ['label de 64 caractères', `https://${'a'.repeat(64)}.example.com`, false, null],
        ['port à zéro de tête (canonique : sans)', 'https://runtime.example.com:0443', false, 'https://runtime.example.com'],
        ['port 8443 à zéro de tête', 'https://runtime.example.com:08443', false, 'https://runtime.example.com:8443'],
        ['schéma http en majuscules avec drapeau', 'HTTP://127.0.0.1:3000/', true, 'http://127.0.0.1:3000'],
        ['https://localhost sans drapeau (https toujours admis)', 'https://localhost:8443', false, 'https://localhost:8443'],
        ['espace insécable', 'https://runtime.example.com/a\u00a0b', false, null],
        ['barre oblique inverse', 'https://runtime.example.com\\x', false, null],
        ['entrée non chaîne', 42 as unknown as string, false, null],
    ];
    for (const [name, input, allowDevHttp, expected] of extra) {
        test(`(API) ${name}`, () => {
            expect(canonicalRuntimeUrl(input, { allowDevHttp })).toBe(expected);
        });
    }

    test('URL non canonique (même canonisable) refusée dans un certificat', () => {
        expect(isCanonicalRuntimeUrl('https://Runtime.example.com')).toBe(false);
        expect(isCanonicalRuntimeUrl('https://runtime.example.com:443')).toBe(false);
        expect(isCanonicalRuntimeUrl('https://runtime.example.com/')).toBe(false);
        expect(isCanonicalRuntimeUrl('https://runtime.example.com')).toBe(true);
    });
});

describe('dépôt du certificat : règle d’URL de la crate et drapeau de développement (Q12)', () => {
    sameAsCrate('runtime-cert.json');
    const stored = JSON.parse(readVector<{ storedJson: string }>('runtime-cert.json').storedJson) as Record<string, unknown>;
    const expected = { orgId: String(stored.orgId), adminId: String(stored.adminId), nowSecs: Number(stored.issuedAt) };
    const withUrl = (url: string) => ({ ...stored, url });

    test('certificat de référence accepté', () => {
        expect(validateRuntimeCertificate(stored, expected).ok).toBe(true);
    });

    test('http://127.0.0.1:<port> : refusé par défaut, accepté avec le drapeau de développement', () => {
        expect(validateRuntimeCertificate(withUrl('http://127.0.0.1:8080'), expected)).toEqual({ ok: false, code: 'cert_invalid' });
        expect(validateRuntimeCertificate(withUrl('http://127.0.0.1:8080'), { ...expected, allowDevHttp: true }).ok).toBe(true);
        expect(validateRuntimeCertificate(withUrl('http://localhost:8080'), { ...expected, allowDevHttp: true }).ok).toBe(true);
        expect(validateRuntimeCertificate(withUrl('http://runtime.example.com:8080'), { ...expected, allowDevHttp: true }).ok).toBe(false);
        expect(validateRuntimeCertificate(withUrl('http://localhost'), { ...expected, allowDevHttp: true }).ok).toBe(false);
    });

    test('URL que l’ancienne règle (WHATWG) acceptait : refusées comme par la crate', () => {
        for (const url of ['https://[::1]', 'https://run_time.example.com', 'https://runtime.example.com//x', "https://runtime.example.com/a!b"]) {
            expect([url, validateRuntimeCertificate(withUrl(url), expected).ok]).toEqual([url, false]);
        }
    });

    test('AI_RUNTIME_ALLOW_DEV_HTTP_URL : « true » seulement, et seulement si NODE_ENV=development', () => {
        expect(isRuntimeDevHttpUrlAllowed({})).toBe(false);
        expect(isRuntimeDevHttpUrlAllowed({ AI_RUNTIME_ALLOW_DEV_HTTP_URL: 'false', NODE_ENV: 'development' })).toBe(false);
        expect(isRuntimeDevHttpUrlAllowed({ AI_RUNTIME_ALLOW_DEV_HTTP_URL: '1', NODE_ENV: 'development' })).toBe(false);
        expect(isRuntimeDevHttpUrlAllowed({ AI_RUNTIME_ALLOW_DEV_HTTP_URL: 'true' })).toBe(false);
        expect(isRuntimeDevHttpUrlAllowed({ AI_RUNTIME_ALLOW_DEV_HTTP_URL: 'true', NODE_ENV: 'test' })).toBe(false);
        expect(isRuntimeDevHttpUrlAllowed({ AI_RUNTIME_ALLOW_DEV_HTTP_URL: 'true', NODE_ENV: 'staging' })).toBe(false);
        expect(isRuntimeDevHttpUrlAllowed({ AI_RUNTIME_ALLOW_DEV_HTTP_URL: 'true', NODE_ENV: 'development' })).toBe(true);
        expect(isRuntimeDevHttpUrlAllowed({ AI_RUNTIME_ALLOW_DEV_HTTP_URL: 'true', NODE_ENV: 'production' })).toBe(false);
    });
});
