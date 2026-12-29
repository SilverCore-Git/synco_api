import { describe, expect, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { clientAddressBehindProxies, createAiKeySyncLimiters, isAiKeySyncRequest, isAiRuntimeUserApiPath, isRuntimeChannelPath, runtimeChannelLogPath, trustProxyHopsFromEnv } from './runtimeHttpPolicy.js';

describe('journaux du canal (04 §7)', () => {
    test('gabarit sans identifiant ni requête', () => {
        expect(runtimeChannelLogPath('/api/runtime/v1/conversations/0f0e0d0c-0b0a-4908-8706-050403020100/transcript')).toBe('/api/runtime/v1/conversations/:id/transcript');
        expect(runtimeChannelLogPath('/api/runtime/v1/delegations/abc/entries?after=c1&limit=500')).toBe('/api/runtime/v1/delegations/:id/entries');
        expect(runtimeChannelLogPath('/api/runtime/v1/e2ee/threads/cm3thread0001/key-envelope')).toBe('/api/runtime/v1/e2ee/threads/:id/key-envelope');
        // L15-rt : messages et membres écrits par le runtime, lectures W.
        expect(runtimeChannelLogPath('/api/runtime/v1/e2ee/threads/cm3thread0001/messages?after=cm3m1&limit=5')).toBe('/api/runtime/v1/e2ee/threads/:id/messages');
        expect(runtimeChannelLogPath('/api/runtime/v1/e2ee/messages/cm3message0001?limit=0')).toBe('/api/runtime/v1/e2ee/messages/:id');
        expect(runtimeChannelLogPath('/api/runtime/v1/e2ee/threads/cm3thread0001/members')).toBe('/api/runtime/v1/e2ee/threads/:id/members');
        // L15-cdn : ticket de lecture d'un fichier (relais CDN), l'identifiant du fichier n'est jamais journalisé.
        expect(runtimeChannelLogPath('/api/runtime/v1/e2ee/files/cm3file0001/download')).toBe('/api/runtime/v1/e2ee/files/:id/download');
        expect(runtimeChannelLogPath('/api/runtime/v1/conversations/s1/tools/create_task/execute')).toBe('/api/runtime/v1/conversations/:id/tools/:id/execute');
        expect(runtimeChannelLogPath('/api/runtime/v1/users/u-1/sign-key')).toBe('/api/runtime/v1/users/:id/sign-key');
        expect(runtimeChannelLogPath('/api/runtime/v1/register')).toBe('/api/runtime/v1/register');
        expect(runtimeChannelLogPath('/api/runtime/v1/secret-inconnu')).toBe('/api/runtime/v1/:id');
    });

    test('détection du préfixe', () => {
        expect(isRuntimeChannelPath('/api/runtime/v1/register')).toBe(true);
        expect(isRuntimeChannelPath('/api/runtime/v10/x')).toBe(false);
        // Casse quelconque, comme le routage Express (relecture M5).
        expect(isRuntimeChannelPath('/API/Runtime/V1/conversations/s1/push')).toBe(true);
        expect(runtimeChannelLogPath('/API/Runtime/V1/Conversations/sess-42/Push')).toBe('/api/runtime/v1/conversations/:id/push');
        expect(isRuntimeChannelPath('/api/orgs/o/ai/runtime')).toBe(false);
    });
});

describe('aiLimiter : routes utilisateur du mode runtime', () => {
    test('reconnues', () => {
        for (const p of ['/runtime', '/runtime/', '/runtime/delegations', '/runtime/delegations/current/missing', '/runtime/delegations/d1/entries',
            '/feature-policies', '/feature-policies/me', '/feature-policies/autonomous_mode/members/remove', '/feature-policies/me/autonomous_mode/opt-in',
            '/gateway-ticket', '/sessions/s1/runtime-ticket', '/sessions/s1/switch-to-runtime', '/sessions/s1/switch-to-local', '/sessions/s1/inbox', '/sessions/s1/key']) {
            expect({ p, ok: isAiRuntimeUserApiPath(p) }).toEqual({ p, ok: true });
        }
    });

    test('le chat et les autres routes IA gardent le quota de 30 / min', () => {
        for (const p of ['/chat', '/chat/s1/tool-result', '/proxy', '/tools/list_members/execute', '/sessions', '/sessions/s1', '/runtimeX', '/sessions/s1/key/x']) {
            expect({ p, ok: isAiRuntimeUserApiPath(p) }).toEqual({ p, ok: false });
        }
    });
});

describe('adresse du client hors Express (trust proxy N, relecture I2)', () => {
    test('même règle que proxy-addr avec une confiance numérique', () => {
        expect(clientAddressBehindProxies('10.0.0.2', undefined, 1)).toBe('10.0.0.2');
        expect(clientAddressBehindProxies('10.0.0.2', '203.0.113.9', 1)).toBe('203.0.113.9');
        // Un client qui falsifie X-Forwarded-For : le proxy ajoute la vraie adresse à droite.
        expect(clientAddressBehindProxies('10.0.0.2', '1.2.3.4, 203.0.113.9', 1)).toBe('203.0.113.9');
        expect(clientAddressBehindProxies('10.0.0.2', '1.2.3.4, 203.0.113.9, 10.0.0.1', 2)).toBe('203.0.113.9');
        expect(clientAddressBehindProxies('10.0.0.2', '203.0.113.9', 0)).toBe('10.0.0.2');
        expect(clientAddressBehindProxies('10.0.0.2', ['1.2.3.4', '203.0.113.9'], 5)).toBe('1.2.3.4');
    });

    test('TRUST_PROXY_HOPS', () => {
        expect(trustProxyHopsFromEnv({ TRUST_PROXY_HOPS: '1' })).toBe(1);
        expect(trustProxyHopsFromEnv({})).toBe(0);
        expect(trustProxyHopsFromEnv({ TRUST_PROXY_HOPS: 'x' })).toBe(0);
    });
});

describe('PC19 (L03d) : synchro des clés derrière un NAT', () => {
    test('requêtes reconnues : courante, manquantes, entrées, renouvellement — et elles seules', () => {
        const yes: Array<[string, string]> = [
            ['GET', '/api/orgs/o1/ai/runtime/delegations/current'], ['GET', '/api/orgs/o1/ai/runtime/delegations/current/missing'],
            ['POST', '/api/orgs/o1/ai/runtime/delegations/d-1/entries'], ['POST', '/api/orgs/o1/ai/runtime/delegations'],
            ['get', '/API/Orgs/o1/AI/Runtime/Delegations/Current/'],
        ];
        const no: Array<[string, string]> = [
            ['DELETE', '/api/orgs/o1/ai/runtime/delegations/current'], ['GET', '/api/orgs/o1/ai/runtime/delegations/d-1/mandate'],
            ['DELETE', '/api/orgs/o1/ai/runtime/delegations'], ['GET', '/api/orgs/o1/ai/runtime'], ['POST', '/api/orgs/o1/ai/chat'],
            ['POST', '/api/orgs/o1/ai/runtime/delegations/d-1/entries/x'], ['GET', '/api/orgs/o1/ai/runtime/delegations/current/missing/x'],
            ['POST', '/api/orgs/o1/ai/runtime/delegations/current/missing'], ['GET', '/api/runtime/v1/delegations'],
        ];
        for (const [m, p] of yes) expect({ m, p, ok: isAiKeySyncRequest(m, p) }).toEqual({ m, p, ok: true });
        for (const [m, p] of no) expect({ m, p, ok: isAiKeySyncRequest(m, p) }).toEqual({ m, p, ok: false });
    });

    async function nat(limits: { authFailuresPerIp: number; perUser: number }) {
        const { authFailures, perUser } = createAiKeySyncLimiters({ ...limits, windowMs: 60_000 });
        const app = express();
        app.set('trust proxy', false);
        app.use('/api', authFailures);
        // authMiddleware simulé : jeton = identifiant de l'utilisateur, absent → 401.
        app.use('/api/orgs/:orgId/ai', (req: Request, res: Response, next: NextFunction) => {
            const sub = req.header('authorization');
            if (!sub) return void res.status(401).json({ error: 'unauthorized' });
            req.user = { sub } as Request['user'];
            next();
        }, perUser);
        // Refus métier (403) d'un utilisateur authentifié, par exemple non-membre de l'org.
        app.use((req: Request, res: Response) => void (req.user?.sub === 'refused' ? res.status(403).json({ error: 'forbidden' }) : res.json({ ok: true })));
        const server: Server = await new Promise((resolve) => {
            const s = app.listen(0, () => resolve(s));
        });
        const port = (server.address() as AddressInfo).port;
        const hit = async (path: string, user?: string, method = 'GET') =>
            (await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: user ? { authorization: user } : {} })).status;
        return { hit, close: () => new Promise<void>((r) => server.close(() => r())) };
    }

    test('quota PAR UTILISATEUR : deux membres derrière la même adresse ne se gênent pas', async () => {
        const t = await nat({ authFailuresPerIp: 100, perUser: 3 });
        try {
            const path = '/api/orgs/o1/ai/runtime/delegations/current/missing';
            for (let i = 0; i < 3; i++) expect(await t.hit(path, 'alice')).toBe(200);
            expect(await t.hit(path, 'alice')).toBe(429);
            for (let i = 0; i < 3; i++) expect(await t.hit(path, 'bob')).toBe(200);
            expect(await t.hit(path, 'bob')).toBe(429);
            // Hors synchro : le limiteur par utilisateur ne s'applique pas.
            expect(await t.hit('/api/orgs/o1/ai/runtime', 'alice')).toBe(200);
        } finally {
            await t.close();
        }
    });

    test('relecture M8 : un 403 métier ne consomme pas le compteur d’échecs de l’adresse', async () => {
        const t = await nat({ authFailuresPerIp: 2, perUser: 100 });
        try {
            const path = '/api/orgs/o1/ai/runtime/delegations/current';
            for (let i = 0; i < 5; i++) expect(await t.hit(path, 'refused')).toBe(403);
            expect(await t.hit(path, 'alice')).toBe(200);
        } finally {
            await t.close();
        }
    });

    test('sans jeton valide : les échecs sont comptés par adresse', async () => {
        const t = await nat({ authFailuresPerIp: 2, perUser: 100 });
        try {
            const path = '/api/orgs/o1/ai/runtime/delegations/d-1/entries';
            expect(await t.hit(path, undefined, 'POST')).toBe(401);
            expect(await t.hit(path, undefined, 'POST')).toBe(401);
            expect(await t.hit(path, undefined, 'POST')).toBe(429);
            // Les requêtes authentifiées réussies ne consomment pas ce compteur… mais il est plein pour l'adresse.
            expect(await t.hit(path, 'alice', 'POST')).toBe(429);
        } finally {
            await t.close();
        }
    });
});

describe('quotas des routes IA : trois compteurs, et hors du quota global par IP une fois authentifiées', () => {
    test('appels au modèle, outils de la boucle, routes runtime', async () => {
        const { aiLimitBucket, AI_LIMIT_PER_MIN } = await import('./runtimeHttpPolicy.js');
        expect(aiLimitBucket('/proxy')).toBe('model');
        expect(aiLimitBucket('/chat')).toBe('model');
        expect(aiLimitBucket('/chat/s1/tool-result')).toBe('model');
        expect(aiLimitBucket('/transcription/transcribe')).toBe('model'); // appel payé au fournisseur de transcription
        expect(aiLimitBucket('/transcription/usage')).toBe('tooling');
        expect(aiLimitBucket('/tools/list_tasks/execute')).toBe('tooling');
        expect(aiLimitBucket('/tools')).toBe('tooling');
        expect(aiLimitBucket('/sessions/s1/plans/p1')).toBe('runtime');
        // Le budget du fournisseur reste le compteur le plus serré.
        expect(AI_LIMIT_PER_MIN.model).toBeLessThan(AI_LIMIT_PER_MIN.tooling);
    });

    test('quota global : une requête IA avec jeton est comptée par utilisateur, sans jeton par IP', async () => {
        const { isAuthenticatedAiApiRequest } = await import('./runtimeHttpPolicy.js');
        const bearer = { authorization: 'Bearer abc' };
        expect(isAuthenticatedAiApiRequest({ path: '/orgs/o1/ai/proxy', headers: bearer })).toBe(true);
        expect(isAuthenticatedAiApiRequest({ path: '/orgs/o1/ai/tools/x/execute', headers: bearer })).toBe(true);
        expect(isAuthenticatedAiApiRequest({ path: '/orgs/o1/ai/proxy', headers: {} })).toBe(false);
        expect(isAuthenticatedAiApiRequest({ path: '/orgs/o1/spaces', headers: bearer })).toBe(false);
        expect(isAuthenticatedAiApiRequest({ path: '/orgs/o1/aircraft', headers: bearer })).toBe(false);
    });
});
