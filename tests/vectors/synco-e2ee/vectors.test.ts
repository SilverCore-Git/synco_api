import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { rt1EnvelopeBytes, verifyRt1Envelope } from '../../../src/services/aiRuntime/conversationE2ee.js';

/**
 * Vecteurs de la crate `synco-e2ee` (synco_ai_runtime/crates/synco-e2ee/tests/vectors/), copiés À
 * L'IDENTIQUE dans ce dossier (L03c) et rejoués contre l'implémentation de l'API :
 *   - rt1-envelope.json : octets et signature de l'enveloppe rt1 (03 §10), vérifiés par
 *     `POST /api/runtime/v1/e2ee/threads/:threadId/key-envelope` (00 §6 Q11 = B) ;
 *   - runtime-identity.json (`urlCases`) : URL canonique du runtime (01 §3, 00 §6 Q12 = A).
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

    test('clé illisible ou signature de mauvaise longueur → refusée', () => {
        expect(verifyRt1Envelope('{', v.bytes, v.signature)).toBe(false);
        expect(verifyRt1Envelope({ kty: 'EC' }, v.bytes, v.signature)).toBe(false);
        expect(verifyRt1Envelope(v.csk, v.bytes, Buffer.alloc(63).toString('base64'))).toBe(false);
    });
});
