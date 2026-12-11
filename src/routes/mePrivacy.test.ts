import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { mock } from 'bun:test';
import { openSubjectFile } from '../privacy/privacyRequests.js';
import { createMePrivacyRouter } from './mePrivacy.js';
import { makeBench, type Bench } from './privacyRoutesTestkit.js';

/** `/api/me/privacy` (R4) : « Mes données ». Une personne ne voit jamais la demande, l'export ni l'historique d'une autre. */

type Api = Awaited<ReturnType<Bench['start']>>;
let bench: Bench;
let api: Api;
const P = '/api/me/privacy';

beforeEach(async () => {
    bench = makeBench();
    api = await bench.start((app, deps) => app.use(P, createMePrivacyRouter(deps)));
    bench.fake.seed('user', { id: 'alice', email: 'alice@example.org', name: 'Alice' });
    bench.fake.seed('user', { id: 'bob', email: 'bob@example.org', name: 'Bob' });
});
afterEach(() => api.close());

const ids = (body: unknown, key: string): string[] => ((body as Record<string, Array<{ id: string }>>)[key] ?? []).map((item) => item.id);

describe('authentification', () => {
    test('sans identité : 401 partout', async () => {
        for (const [method, path] of [['GET', ''], ['GET', '/requests'], ['POST', '/requests'], ['POST', '/requests/x/confirm'], ['POST', '/export'], ['GET', '/export'], ['GET', '/export/x'], ['GET', '/access-log']]) {
            expect((await api.call(null, method!, `${P}${path}`, method === 'POST' ? {} : undefined)).status, `${method} ${path}`).toBe(401);
        }
    });

    test('réponses jamais mises en cache', async () => {
        expect((await api.call('alice', 'GET', P)).headers.get('cache-control')).toBe('no-store');
    });
});

describe('ce qu\'on détient sur moi', () => {
    test('par type : nombre, finalité, durée, prochaine suppression, uniquement MES lignes', async () => {
        bench.fake.seed('notification', { id: 'n1', userId: 'alice', type: 'MESSAGE', title: 't', body: 'b' });
        bench.fake.seed('notification', { id: 'n2', userId: 'bob', type: 'MESSAGE', title: 't', body: 'b' });
        const res = await api.call('alice', 'GET', P);
        expect(res.status).toBe(200);
        const types = (res.body as { types: Array<{ dataTypeId: string; count: number | null; purpose: string; retention: string; nextDeletionAt?: string | null }> }).types;
        const notifications = types.find((type) => type.dataTypeId === 'notifications')!;
        expect(notifications.count).toBe(1);
        expect(notifications.purpose.length).toBeGreaterThan(3);
        expect(notifications.retention).toContain('jours');
        expect('nextDeletionAt' in notifications).toBe(true);
        expect(res.text).not.toContain('bob@example.org');
    });
});

describe('mes demandes', () => {
    test('créer, lister : seulement les miennes, et jamais un membre de l\'équipe', async () => {
        const created = await api.call('alice', 'POST', `${P}/requests`, { type: 'ACCESS' });
        expect(created.status).toBe(201);
        await api.call('bob', 'POST', `${P}/requests`, { type: 'ERASURE' });
        const mine = await api.call('alice', 'GET', `${P}/requests`);
        expect((mine.body as { requests: Array<{ type: string }> }).requests.map((request) => request.type)).toEqual(['ACCESS']);
        expect(mine.text).not.toContain('handledById');
        expect((await api.call('alice', 'POST', `${P}/requests`, { type: 'ACCESS' })).status).toBe(409);
        expect((await api.call('alice', 'POST', `${P}/requests`, { type: 'N_IMPORTE_QUOI' })).status).toBe(400);
        expect((await api.call('alice', 'POST', `${P}/requests`, {})).status).toBe(400);
    });

    test("l'identité d'une demande reçue par e-mail se confirme depuis SON compte, jamais depuis celui d'un autre", async () => {
        const requests = await bench.deps.requests();
        const { createRequestByAdmin } = await import('../privacy/privacyRequests.js');
        const view = await createRequestByAdmin(requests, { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'alice' }, 'ref');
        expect((await api.call('bob', 'POST', `${P}/requests/${view.id}/confirm`, {})).status).toBe(404);
        expect((await api.call('bob', 'POST', `${P}/requests/inconnue/confirm`, {})).status).toBe(404);
        expect(bench.fake.rows('privacyRequest')[0]!.status).toBe('IDENTITY_PENDING');
        const mine = await api.call('alice', 'GET', `${P}/requests`);
        expect((mine.body as { requests: Array<{ needsConfirmation: boolean }> }).requests[0]!.needsConfirmation).toBe(true);
        expect((await api.call('alice', 'POST', `${P}/requests/${view.id}/confirm`, {})).status).toBe(200);
        expect(bench.fake.rows('privacyRequest')[0]!.status).toBe('IN_PROGRESS');
    });

    test('un identifiant de personne dans l\'URL ou le corps est ignoré : seule l\'identité du jeton compte', async () => {
        await api.call('bob', 'POST', `${P}/requests`, { type: 'ACCESS' });
        const spoof = await api.call('alice', 'GET', `${P}/requests?userId=bob&subjectUserId=bob`);
        expect((spoof.body as { requests: unknown[] }).requests).toEqual([]);
        const created = await api.call('alice', 'POST', `${P}/requests`, { type: 'PORTABILITY', subjectUserId: 'bob', userId: 'bob' });
        expect(created.status).toBe(201);
        expect(bench.fake.rows('privacyRequest').find((row) => row.type === 'PORTABILITY')?.subjectUserId).toBe('alice');
    });
});

describe('export', () => {
    test('demande asynchrone, état, téléchargement : seulement le mien', async () => {
        bench.fake.seed('notification', { id: 'n1', userId: 'alice', type: 'MESSAGE', title: 'POUR ALICE', body: 'b' });
        bench.fake.seed('notification', { id: 'n2', userId: 'bob', type: 'MESSAGE', title: 'POUR BOB', body: 'b' });
        const started = await api.call('alice', 'POST', `${P}/export`, {});
        expect(started.status).toBe(202);
        const { id } = started.body as { id: string };
        await bench.flush();
        const status = await api.call('alice', 'GET', `${P}/export/${id}`);
        expect((status.body as { status: string }).status).toBe('READY');
        expect(status.text).not.toContain('POUR ALICE');
        const download = await api.call('alice', 'GET', `${P}/export/${id}?download=1`);
        expect(download.status).toBe(200);
        expect(download.text).toContain('POUR ALICE');
        expect(download.text).not.toContain('POUR BOB');
        expect(ids(((await api.call('alice', 'GET', `${P}/export`)).body), 'exports')).toEqual([id]);
        // Un autre utilisateur : introuvable, y compris au téléchargement ; sa liste est vide.
        expect((await api.call('bob', 'GET', `${P}/export/${id}`)).status).toBe(404);
        expect((await api.call('bob', 'GET', `${P}/export/${id}?download=1`)).status).toBe(404);
        expect(ids(((await api.call('bob', 'GET', `${P}/export`)).body), 'exports')).toEqual([]);
        expect(sentToAlice()).toBe(true);
    });

    const sentToAlice = (): boolean => bench.sent.length > 0 && bench.sent.every((entry) => entry.to === 'alice@example.org');

    test("un export en cours bloque un second ; trois par jour au plus", async () => {
        expect((await api.call('alice', 'POST', `${P}/export`, {})).status).toBe(202);
        expect((await api.call('alice', 'POST', `${P}/export`, {})).status).toBe(409);
        await bench.flush();
        for (let i = 0; i < 2; i++) {
            expect((await api.call('alice', 'POST', `${P}/export`, {})).status).toBe(202);
            await bench.flush();
        }
        expect((await api.call('alice', 'POST', `${P}/export`, {})).status).toBe(429);
    });
});

describe('historique des accès à ma fiche', () => {
    test("qui, quand, pourquoi : les accès à MES demandes, jamais l'identité de l'équipe ni les accès aux autres", async () => {
        const requests = await bench.deps.requests();
        const mine = await api.call('alice', 'POST', `${P}/requests`, { type: 'ACCESS' });
        const theirs = await api.call('bob', 'POST', `${P}/requests`, { type: 'ACCESS' });
        await openSubjectFile(requests, (mine.body as { id: string }).id, 'vérification de la demande d’accès', 'referent-secret');
        await openSubjectFile(requests, (theirs.body as { id: string }).id, 'motif concernant uniquement bob', 'referent-secret');
        const log = await api.call('alice', 'GET', `${P}/access-log`);
        expect(log.status).toBe(200);
        const entries = (log.body as { entries: Array<{ action: string; reason: string | null; request: string }> }).entries;
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ action: 'file_opened', reason: 'vérification de la demande d’accès', request: 'R-1' });
        expect(log.text).not.toContain('referent-secret');
        expect(log.text).not.toContain('bob');
        expect((await api.call('bob', 'GET', `${P}/access-log`)).text).not.toContain('alice');
    });
});

describe('compte banni (PC123) : « Mes données » reste ouverte, rien d\'autre', () => {
    test('banni → 200 sur /me/privacy, 403 ACCOUNT_BANNED ailleurs (ordre de montage de index.ts)', async () => {
        // mock.module vaut pour tout le processus de test : les autres comptes passent par le vrai service
        // (sinon security/account-deletion.db.test.ts ne voit plus `deleted`).
        const real = await import('@/services/banService.js');
        const realGetBanState = real.getBanState;
        const realInvalidate = real.invalidateBanState;
        mock.module('@/services/banService.js', () => ({
            getBanState: async (userId: string) => (userId === 'banni' || userId === 'alice'
                ? { banned: userId === 'banni', bannedAt: null, reason: null }
                : realGetBanState(userId)),
            invalidateBanState: (userId: string): void => realInvalidate(userId),
        }));
        const { banMiddleware } = await import('../middleware/banMiddleware.js');
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => { const user = req.header('x-user'); if (user) Object.assign(req, { user: { sub: user } }); next(); });
        // Même ordre que index.ts : me/privacy, puis le bannissement, puis le reste.
        app.use(P, createMePrivacyRouter(bench.deps));
        app.use('/api', banMiddleware);
        app.get('/api/autre', (_req, res) => { res.json({ ok: true }); });
        const server: Server = app.listen(0);
        await new Promise<void>((resolve) => server.once('listening', () => resolve()));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            bench.fake.seed('user', { id: 'banni', email: 'banni@example.org', name: 'Banni' });
            const call = (path: string, user: string) => fetch(`${base}${path}`, { headers: { 'x-user': user } });
            expect((await call(`${P}`, 'banni')).status).toBe(200);
            expect((await call(`${P}/requests`, 'banni')).status).toBe(200);
            const other = await call('/api/autre', 'banni');
            expect(other.status).toBe(403);
            expect(((await other.json()) as { code: string }).code).toBe('ACCOUNT_BANNED');
            expect((await call('/api/autre', 'alice')).status).toBe(200);
        } finally {
            server.close();
        }
    });
});
