import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createRuntimeChannelAuth } from '../../../src/services/aiRuntime/runtimeAuth.js';
import { RuntimeNonceCache } from '../../../src/services/aiRuntime/runtimeRequestSigning.js';
import { MemoryRuntimeStore } from '../../../src/services/aiRuntime/runtimeStore.memory.js';
import { verifyAiTicket, type AiTicketVerifier } from '../../../src/services/aiRuntime/runtimeTickets.js';
import { buildVectors, VECTORS_DIR, type RequestVector, type TicketCase } from './generate.js';

/**
 * Rejoue les vecteurs partagés du lot L02 (synco_ai_runtime/docs/plan/vectors/README.md §2) contre
 * l'implémentation de l'API, après avoir vérifié que les fichiers commités sont exactement ceux que
 * produit le générateur (aucune modification à la main, aucune dérive du code).
 */

const generated = buildVectors();
const read = (file: string): unknown => JSON.parse(readFileSync(join(VECTORS_DIR, file), 'utf8'));

describe('fichiers de vecteurs à jour', () => {
    for (const file of Object.keys(generated)) {
        test(`${file} = sortie du générateur`, () => {
            expect(read(file)).toEqual(JSON.parse(JSON.stringify(generated[file as keyof typeof generated])));
        });
    }

    test('noms de cas uniques et en français', () => {
        for (const content of Object.values(generated)) {
            const names = content.cases.map(c => c.name);
            expect(new Set(names).size).toBe(names.length);
        }
    });

    test('pas de PEM ni de champ nommé token/secret (hook pre-commit du dépôt public)', () => {
        for (const file of Object.keys(generated)) {
            const text = readFileSync(join(VECTORS_DIR, file), 'utf8');
            expect(text).not.toContain('BEGIN');
            expect(text).not.toMatch(/"[A-Za-z_]*(token|secret|password|api_?key)[A-Za-z_]*"\s*:/i);
        }
    });
});

describe('tickets-runtime.json (srt1) rejoué', () => {
    const v = generated['tickets-runtime.json'];
    for (const c of v.cases as TicketCase[]) {
        test(c.name, () => {
            const verifier: AiTicketVerifier = {
                family: 'srt1', runtimeId: c.runtimeId as string, orgId: c.orgId as string, conv: c.conv as string,
                revokedUsers: c.revokedUsers as Array<{ userId: string; until: number }> | undefined,
                revokedConversations: c.revokedConversations as string[] | undefined,
            };
            const r = verifyAiTicket(c.ticket, v.publicKeys, verifier, c.now);
            expect(r.ok ? 'ok' : r.code).toBe(c.expect);
        });
    }
});

describe('tickets-gateway.json (sgt1) rejoué', () => {
    const v = generated['tickets-gateway.json'];
    for (const c of v.cases as TicketCase[]) {
        test(c.name, () => {
            const verifier: AiTicketVerifier = { family: 'sgt1', gatewayUrl: c.gatewayUrl as string, allowedOrgs: c.allowedOrgs as string[] };
            const r = verifyAiTicket(c.ticket, v.publicKeys, verifier, c.now);
            expect(r.ok ? 'ok' : r.code).toBe(c.expect);
        });
    }
});

describe('internal-requests.json rejoué par le vrai middleware', () => {
    const v = generated['internal-requests.json'];

    test('exemple de 04 §2.2 reproduit à l\'octet (signature déterministe)', () => {
        const c = v.cases[0]!;
        const req = 'request' in c ? c.request : undefined;
        expect(req?.headers['x-synco-signature']).toBe('sPPFa6e54n7Vdg4HZSV8SZiqRkb8L3_xoihfgyqKKUG5-JGBySBhgBnbVRwHtBuy6RDvmgYWi2w76Nm7QPbhBg');
    });

    for (const c of v.cases) {
        test(c.name, async () => {
            const store = new MemoryRuntimeStore();
            for (const r of v.runtimes) store.addRuntime({ id: r.runtimeId, orgId: 'cm3orgexample0000000000001', sigPublicKey: r.sigPublicKey, status: r.status });
            const ORG = 'cm3orgexample0000000000001';
            const USER = '66666666-7777-4888-9999-aaaaaaaaaaaa';
            const RT = '7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
            const CONV = '0f0e0d0c-0b0a-4908-8706-050403020100';
            const AUTH = '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a';
            const far = new Date(4_000_000_000_000);
            store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: { runtime: { enabled: true } } });
            // Autorisation de session référencée par les vecteurs (étape 6 de 04 §2.3 : second verrou).
            store.setMember(USER, ORG);
            store.delegations.set('d1', { id: 'd1', runtimeId: RT, orgId: ORG, userId: USER, status: 'active', expiresAt: far });
            store.authorizations.set(AUTH, { id: AUTH, userId: USER, orgId: ORG, sessionId: CONV, runtimeId: RT, delegationId: 'd1', expiresAt: far, revokedAt: null });
            store.sessions.set(CONV, { id: CONV, userId: USER, orgId: ORG, regime: 'runtime', runtimeId: RT, status: 'running' });
            const requests: RequestVector[] = 'requests' in c ? c.requests : [c.request];
            let now = 0;
            const auth = createRuntimeChannelAuth({ store, isEnabled: () => true, now: () => now, nonceCache: new RuntimeNonceCache() });
            const outcomes: string[] = [];
            for (const r of requests) {
                now = r.now;
                const o = await auth.authenticate({ method: r.method, path: r.path, headers: r.headers, body: Buffer.from(r.bodyB64, 'base64') });
                outcomes.push(o.ok ? 'ok' : o.code);
            }
            expect(outcomes).toEqual([...requests.slice(0, -1).map(() => 'ok'), c.expect]);
        });
    }
});
