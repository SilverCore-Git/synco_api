import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express, { NextFunction, Request, Response } from 'express';
import type { Server } from 'http';
import { createCdnAuthFailureLimiter, createCdnUserLimiters } from './cdnRateLimits.js';

// Même ordre de montage que index.ts, quotas réduits pour les tests :
// limiteur d'échecs d'auth par IP -> authentification -> quotas par utilisateur.
const LIMITS = { authFailuresPerIp: 3, writesPerUser: 3, readsPerUser: 3 };

let server: Server;
let baseUrl = '';

beforeAll(async () => {
    const app = express();
    app.use('/cdn', createCdnAuthFailureLimiter(LIMITS));
    app.use('/cdn', (req: Request, res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (!sub) {
            res.status(401).json({ error: 'unauthenticated' });
            return;
        }
        (req as any).user = { sub };
        next();
    }, ...createCdnUserLimiters(LIMITS), (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

const req = (user: string | null, method: string, path: string, headers: Record<string, string> = {}) =>
    fetch(`${baseUrl}/cdn${path}`, { method, headers: { ...(user ? { 'x-test-user': user } : {}), ...headers } });

const statuses = async (n: number, make: () => Promise<globalThis.Response>) => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push((await make()).status);
    return out;
};

describe('écritures : les ouvertures sont comptées, pas leurs suites', () => {

    test('ouvertures d\'envoi limitées par utilisateur', async () => {
        expect(await statuses(4, () => req('w1', 'POST', '/transfers/uploads'))).toEqual([200, 200, 200, 429]);
    });

    test('renouvellement et abandon ne consomment pas le quota d\'écriture', async () => {
        expect(await statuses(2, () => req('w2', 'POST', '/transfers/uploads'))).toEqual([200, 200]);
        expect(await statuses(5, () => req('w2', 'POST', '/transfers/uploads/abc/renew'))).toEqual([200, 200, 200, 200, 200]);
        expect((await req('w2', 'DELETE', '/transfers/uploads/abc')).status).toBe(200);
        // Il reste exactement une ouverture.
        expect(await statuses(2, () => req('w2', 'POST', '/transfers/uploads'))).toEqual([200, 429]);
    });

    test('remplacer le contenu est une ouverture comptée', async () => {
        expect(await statuses(4, () => req('w3', 'POST', '/transfers/uploads/replace/f'))).toEqual([200, 200, 200, 429]);
    });

    test('supprimer un fichier reste une écriture comptée', async () => {
        expect(await statuses(4, () => req('w4', 'DELETE', '/fileid'))).toEqual([200, 200, 200, 429]);
    });
});

describe('lectures', () => {

    test('lectures de métadonnées limitées par utilisateur', async () => {
        expect(await statuses(4, () => req('r1', 'GET', '/meta/x'))).toEqual([200, 200, 200, 429]);
    });
});

describe('par utilisateur, pas par IP', () => {

    test('un utilisateur à son quota ne bloque pas les autres (même IP)', async () => {
        expect(await statuses(4, () => req('nat-a', 'POST', '/transfers/uploads'))).toEqual([200, 200, 200, 429]);
        expect((await req('nat-b', 'POST', '/transfers/uploads')).status).toBe(200);
    });
});

describe('avant authentification : seuls les échecs comptent par IP', () => {

    test('des dizaines de requêtes authentifiées (seuil : 3) ne bloquent pas l\'IP', async () => {
        // (Limiteur partagé par toute la suite : toutes les requêtes
        // précédentes, venues de 127.0.0.1, étaient authentifiées.)
        expect((await req('ok', 'GET', '/meta/y')).status).toBe(200);
    });

    test('les requêtes non authentifiées sont bloquées après le seuil', async () => {
        expect(await statuses(4, () => req(null, 'GET', '/meta/x'))).toEqual([401, 401, 401, 429]);
    });
});
