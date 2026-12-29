import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    MAX_TD_LENGTH, isConversationKeyDmNonce, checkRuntimeMessageIv, checkTextDeclarations, declarationTargetDigest, parseTextDeclaration, threadNonceAllowed, userDmNonceAllowed, userIvAllowed,
} from './textDeclaration.js';

// Vecteurs figés par L00i / L00j (copies conformes de synco_ai_runtime/docs/plan/vectors/).
const dir = join(import.meta.dir, '../../../tests/vectors/action-plan');
const TD = JSON.parse(readFileSync(join(dir, 'text-declaration.json'), 'utf8'));
const V3 = JSON.parse(readFileSync(join(dir, 'message-v3.json'), 'utf8'));

type DecisionCase = { name: string; orgId: string; userId: string; planId: string; accepted: number[]; serverDigests: Record<string, string>; textDeclarations: { n: number; value: string }[]; expect: string };

describe('text-declaration.json : apiDecisionCases (12 §12.1)', () => {
    for (const c of TD.apiDecisionCases as DecisionCase[]) {
        test(c.name, () => {
            const r = checkTextDeclarations(c.textDeclarations, {
                orgId: c.orgId, userId: c.userId, planId: c.planId, accepted: new Set(c.accepted), executorOf: () => 'agent', serverDigests: c.serverDigests,
            });
            expect(r.ok ? 'ok' : r.code).toBe(c.expect);
            if (r.ok) expect([...r.byN.values()]).toEqual(c.textDeclarations.map((d) => d.value));
        });
    }
    test("déclaration d'une action d'exécutant device : invalid_body", () => {
        const c = (TD.apiDecisionCases as DecisionCase[])[0]!;
        const r = checkTextDeclarations(c.textDeclarations, {
            orgId: c.orgId, userId: c.userId, planId: c.planId, accepted: new Set(c.accepted), executorOf: (n) => (n === 2 ? 'device' : 'agent'), serverDigests: c.serverDigests,
        });
        expect(r).toEqual({ ok: false, code: 'invalid_body' });
    });
    test('condensat absent de serverDigests : plan_digest_mismatch', () => {
        const c = (TD.apiDecisionCases as DecisionCase[])[0]!;
        const r = checkTextDeclarations(c.textDeclarations.slice(0, 1), {
            orgId: c.orgId, userId: c.userId, planId: c.planId, accepted: new Set(c.accepted), executorOf: () => 'agent', serverDigests: {},
        });
        expect(r).toEqual({ ok: false, code: 'plan_digest_mismatch' });
    });
});

describe('text-declaration.json : declarationCases (forme et condensat de cible)', () => {
    for (const c of TD.declarationCases as { name: string; segment: string; targetDigestHex: string }[]) {
        test(c.name, () => {
            const d = parseTextDeclaration(c.segment);
            expect(d).not.toBeNull();
            expect(declarationTargetDigest(d!)).toBe(c.targetDigestHex);
        });
    }
    test('formes refusées : JSON non canonique, signature courte, clé inconnue, segment trop long', () => {
        const ok = (TD.declarationCases[0] as { segment: string }).segment;
        const [, body, sig] = ok.split(':');
        const json = Buffer.from(body!, 'base64url').toString('utf8');
        const spaced = Buffer.from(json.replace(':', ': '), 'utf8').toString('base64url');
        expect(parseTextDeclaration(`td1:${spaced}:${sig}`)).toBeNull();
        expect(parseTextDeclaration(`td1:${body}:${Buffer.alloc(63).toString('base64url')}`)).toBeNull();
        const extra = Buffer.from(json.replace('{', '{"x":1,'), 'utf8').toString('base64url');
        expect(parseTextDeclaration(`td1:${extra}:${sig}`)).toBeNull();
        expect(parseTextDeclaration(`td1:${'A'.repeat(9000)}:${sig}`)).toBeNull();
        expect(parseTextDeclaration(`td1:${body}:${Buffer.alloc(4626).toString('base64url')}`)).toBeNull();
        expect(parseTextDeclaration(`td2:${body}:${sig}`)).toBeNull();
    });
    test('E2EE v5 : signature ML-DSA-87 (4 627 octets) admise, même déclaration', () => {
        const ok = (TD.declarationCases[0] as { segment: string; targetDigestHex: string });
        const [, body] = ok.segment.split(':');
        const segment = `td1:${body}:${Buffer.alloc(4627, 7).toString('base64url')}`;
        expect(segment.length).toBeLessThanOrEqual(MAX_TD_LENGTH);
        expect(declarationTargetDigest(parseTextDeclaration(segment)!)).toBe(ok.targetDigestHex);
    });
});

describe('contrôle à l\'exécution (canal du runtime)', () => {
    const BASE = 'm3.AAECAwQFBgcICQoL.5f1e2d3c-4b5a-4968-8776-655443322110.rt1:a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d.c2lnbmF0dXJlLWRlLXRlc3Q=.0';
    for (const c of TD.apiExecuteCases as { name: string; stored: string | null; ivTd: string | null; expect: string }[]) {
        test(`apiExecuteCases : ${c.name}`, () => {
            const iv = c.ivTd ? `${BASE}.${c.ivTd}` : BASE;
            expect(checkRuntimeMessageIv(iv, 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', c.stored)).toBe(c.expect as 'ok');
        });
    }
    for (const c of (V3.apiCases as { name: string; channel: string; authDelegationId?: string; storedTextDeclaration?: string; iv: string; expect: string }[])) {
        test(`message-v3 apiCases : ${c.name}`, () => {
            if (c.channel === 'runtime') expect(checkRuntimeMessageIv(c.iv, c.authDelegationId!, c.storedTextDeclaration ?? null)).toBe(c.expect as 'ok');
            else expect(userIvAllowed(c.iv)).toBe(c.expect === 'ok');
        });
    }
    test('sockets MP : d3 rt1 refusé, d3 ai admis, d2 inchangé', () => {
        for (const c of V3.dmParseCases as { nonce: string; expect: string }[]) expect(userDmNonceAllowed(c.nonce)).toBe(c.expect === 'ok');
        expect(userDmNonceAllowed('d2.AAEC.cid.sig')).toBe(true);
        expect(userIvAllowed('m3.mal')).toBe(false);
        expect(userIvAllowed(undefined)).toBe(true);
    });
    test('E2EE v5 (D31) : m5 / d5 d\'auteur ai admis, tout autre auteur ou forme refusé ; m4 / d4 inchangés', () => {
        const mkid = 'A'.repeat(22);
        expect(userIvAllowed(`m5.AAEC.cid-1.ai.${mkid}.sig.0`)).toBe(true);
        expect(userIvAllowed(`m5.AAEC.cid-1.rt1:${crypto.randomUUID()}.${mkid}.sig.0`)).toBe(false);
        expect(userIvAllowed(`m5.AAEC.cid-1.ai.${mkid}.sig`)).toBe(false);
        expect(userIvAllowed(`m5.AAEC.cid-1.ai.${mkid}.sig.01`)).toBe(false);
        expect(userDmNonceAllowed(`d5.AAEC.cid-1.3.ai.${mkid}.sig.2`)).toBe(true);
        expect(userDmNonceAllowed(`d5.AAEC.cid-1.3.human.${mkid}.sig.2`)).toBe(false);
        expect(userDmNonceAllowed(`d5.AAEC.cid-1.ai.${mkid}.sig.2`)).toBe(false);
        // Le nonce d'un message de salon ne peut pas porter un d5 interdit non plus.
        expect(threadNonceAllowed(`d5.AAEC.cid-1.3.x.${mkid}.sig.2`)).toBe(false);
        expect(userIvAllowed(`m4.AAEC.cid-1.${mkid}.sig.0`)).toBe(true);
        expect(userDmNonceAllowed(`d4.AAEC.cid-1.1.${mkid}.sig.0`)).toBe(true);
    });
    test('isConversationKeyDmNonce : un d4 ou un d5 bien formé, rien d\'autre', () => {
        const mkid = 'A'.repeat(22);
        expect(isConversationKeyDmNonce(`d4.AAEC.cid-1.1.${mkid}.sig.0`)).toBe(true);
        expect(isConversationKeyDmNonce(`d5.AAEC.cid-1.3.ai.${mkid}.sig.2`)).toBe(true);
        for (const bad of ['', undefined, 'd2.AAEC.cid.sig', `d4.AAEC.cid-1.0.${mkid}.sig.0`, `d4.AAEC.cid-1.${mkid}.sig.0`, `d5.AAEC.cid-1.3.x.${mkid}.sig.2`, `m4.AAEC.cid-1.${mkid}.sig.0`]) {
            expect(isConversationKeyDmNonce(bad)).toBe(false);
        }
    });
});
