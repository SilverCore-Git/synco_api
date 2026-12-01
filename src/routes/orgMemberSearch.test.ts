import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { call, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { createOrgMemberSearchRouter } from './orgMemberSearch.js';
import { MAX_PAGES, PAGE_SIZE, RESULT_LIMIT, memberSearchLimiter, type MemberRow, type MemberSearchPort } from '@/services/orgMemberSearch.js';

const pad = (i: number) => `m${String(i).padStart(6, '0')}`;
let members: MemberRow[] = [];
let pages = 0;
let server: TestServer;
const port: MemberSearchPort = {
    isMember: async (orgId, userId) => orgId === 'o1' && (userId === 'alice' || userId === 'bob'),
    page: async (_orgId, after, take) => { pages++; return members.filter((m) => after === null || m.id > after).slice(0, take); },
};
const row = (i: number, name: string, extra: Partial<MemberRow> = {}): MemberRow => ({ id: pad(i), userId: `u${i}`, role: null, name, email: `u${i}@x.test`, pseudo: null, avatarUrl: null, ...extra });
const as = (u: string) => ({ 'x-test-user': u });
const search = (q: string, org = 'o1', user = 'alice') => call(`${server.url}/api/orgs/${org}/members/search?q=${encodeURIComponent(q)}`, 'GET', as(user));

beforeEach(async () => {
    members = []; pages = 0; memberSearchLimiter.reset();
    server = await startUserApp([['/api/orgs/:orgId/members/search', createOrgMemberSearchRouter(port)]]);
});
afterEach(async () => { await server.close(); });

describe('GET /orgs/:orgId/members/search (PC121)', () => {
    test('hors org : 403 et aucune lecture de membres', async () => {
        members = [row(1, 'Zoé')];
        const r = await search('zo', 'o1', 'mallory');
        expect(r.status).toBe(403);
        expect((await search('zo', 'o2')).status).toBe(403);
        expect(pages).toBe(0);
    });

    test('normalisation : minuscules, sans accents ; nom, e-mail et pseudo ; champs limités au nécessaire', async () => {
        members = [row(1, 'Éloïse Durand'), row(2, 'Autre', { pseudo: 'Zébulon', email: 'secret@x.test' }), row(3, 'Paul', { email: 'PAUL@Mail.test' }), row(4, 'Nul')];
        expect((await search('ELOISE')).body).toEqual({ people: [{ userId: 'u1', name: 'Éloïse Durand', role: null, avatarUrl: null }], truncated: false });
        expect(((await search('zebulon')).body as { people: { userId: string }[] }).people.map((p) => p.userId)).toEqual(['u2']);
        expect(((await search('paul@mail')).body as { people: { userId: string }[] }).people.map((p) => p.userId)).toEqual(['u3']);
        expect(JSON.stringify((await search('zebulon')).body)).not.toContain('secret@x.test');
    });

    test('borne de q : 2 à 64 caractères, sinon 400 sans lecture', async () => {
        expect((await search('a')).status).toBe(400);
        expect((await search(' a ')).status).toBe(400);
        expect((await search('a'.repeat(65))).status).toBe(400);
        expect((await call(`${server.url}/api/orgs/o1/members/search`, 'GET', as('alice'))).status).toBe(400);
        expect(pages).toBe(0);
        expect((await search('ab')).status).toBe(200);
    });

    test('arrêt à 8 résultats, sans parcourir le reste', async () => {
        members = Array.from({ length: 2000 }, (_, i) => row(i, 'Martin'));
        const r = await search('martin');
        expect((r.body as { people: unknown[] }).people).toHaveLength(RESULT_LIMIT);
        expect(pages).toBe(1);
    });

    test('plafond de pages : un membre au-delà de 10 lots n’est pas trouvé, résultat tronqué', async () => {
        const total = PAGE_SIZE * MAX_PAGES + 10;
        members = Array.from({ length: total }, (_, i) => row(i, i === total - 1 ? 'Rare' : 'Commun'));
        const r = await search('rare');
        expect(r.body).toEqual({ people: [], truncated: true });
        expect(pages).toBe(MAX_PAGES);
    });

    test('org plus petite que le plafond : parcours complet, non tronqué', async () => {
        members = Array.from({ length: PAGE_SIZE + 5 }, (_, i) => row(i, i === PAGE_SIZE + 4 ? 'Dernier' : 'Autre'));
        const r = await search('dernier');
        expect(r.body).toEqual({ people: [{ userId: `u${PAGE_SIZE + 4}`, name: 'Dernier', role: null, avatarUrl: null }], truncated: false });
        expect(pages).toBe(2);
    });

    test('débit par utilisateur : 429 au-delà de 30 requêtes / 10 s, l’autre utilisateur n’est pas touché', async () => {
        for (let i = 0; i < 30; i++) expect((await search('ab')).status).toBe(200);
        expect((await search('ab')).status).toBe(429);
        expect((await search('ab', 'o1', 'bob')).status).toBe(200);
    });
});
