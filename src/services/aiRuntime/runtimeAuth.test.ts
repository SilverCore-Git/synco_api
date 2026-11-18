import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express, { type Request } from 'express';
import type { Server } from 'http';
import {
    RUNTIME_AUTH_HEADER,
    RUNTIME_CHANNEL_ERROR_STATUS,
    RUNTIME_ID_HEADER,
    RUNTIME_NONCE_HEADER,
    RUNTIME_SIGNATURE_HEADER,
    RUNTIME_TIMESTAMP_HEADER,
    getRuntimeContext,
    getSessionAuthorization,
    requireRuntimeSignature,
    requireSessionAuthorization,
    runtimeChannelGuards,
} from './runtimeAuth.js';

// Socle L02/L03 : tant que L02 n'a pas implémenté la vérification, le canal interne est FERMÉ.
// Ces tests échouent si un stub laisse passer une requête (handler atteint, contexte posé).

let server: Server;
let baseUrl: string;
let reached = 0;

/** En-têtes bien formés (04 §2.1), signature quelconque : le stub doit refuser quand même. */
const wellFormedHeaders = {
    [RUNTIME_ID_HEADER]: '7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f',
    [RUNTIME_TIMESTAMP_HEADER]: String(Math.floor(Date.now() / 1000)),
    [RUNTIME_NONCE_HEADER]: 'WlpaWlpaWlpaWlpaWlpaWg',
    [RUNTIME_AUTH_HEADER]: '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a',
    [RUNTIME_SIGNATURE_HEADER]: 'A'.repeat(86),
    'content-type': 'application/json',
};

beforeAll(async () => {
    const app = express();
    const mark = (req: Request, res: express.Response) => {
        reached++;
        res.json({ runtime: req.runtime ?? null, session: req.runtimeSession ?? null });
    };
    app.post('/sig', requireRuntimeSignature, mark);
    app.post('/auth-only', requireSessionAuthorization, mark);
    app.post('/conversations/:sessionId/status', ...runtimeChannelGuards, requireSessionAuthorization, mark);
    await new Promise<void>((resolve) => {
        server = app.listen(0, () => resolve());
    });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('canal interne runtime : stub fermé par défaut', () => {
    const cases: Array<[string, Record<string, string>]> = [
        ['/sig', {}],
        ['/sig', wellFormedHeaders],
        ['/auth-only', wellFormedHeaders],
        ['/conversations/0f0e0d0c-0b0a-4908-8706-050403020100/status', wellFormedHeaders],
    ];
    for (const [path, headers] of cases) {
        test(`POST ${path} ${Object.keys(headers).length ? 'avec' : 'sans'} en-têtes → 503 runtime_disabled`, async () => {
            const res = await fetch(`${baseUrl}${path}`, {
                method: 'POST',
                headers,
                body: '{"baseRev":12,"status":"running"}',
            });
            expect(res.status).toBe(503);
            expect(await res.json()).toEqual({ error: 'runtime_disabled' });
        });
    }

    test('aucun handler protégé n\'a été atteint', () => {
        expect(reached).toBe(0);
    });

    test('la chaîne du canal contient requireRuntimeSignature', () => {
        expect(runtimeChannelGuards).toContain(requireRuntimeSignature);
    });
});

describe('contrat', () => {
    test('chaque code machine a un statut HTTP de 04 §8', () => {
        expect(RUNTIME_CHANNEL_ERROR_STATUS.rt_sig_missing).toBe(401);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.rt_unknown).toBe(404);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.rt_rate_limited).toBe(429);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.out_of_scope).toBe(403);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.lease_conflict).toBe(409);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.runtime_disabled).toBe(503);
    });

    test('les accesseurs lèvent hors d\'une route protégée (erreur de montage)', () => {
        const req = {} as Request;
        expect(() => getRuntimeContext(req)).toThrow();
        expect(() => getSessionAuthorization(req)).toThrow();
    });
});
