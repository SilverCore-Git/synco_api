import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { DAY_MS } from '../privacy/purgeEngine.js';
import { createAdminPrivacyRouter } from './adminPrivacy.js';
import { SUPER, makeBench, type Bench } from './privacyRoutesTestkit.js';

/**
 * Contrôles d'accès des routes admin RGPD (R3, R4) : lecture pour tout admin, TOUTES les actions
 * sensibles pour le référent données ou le super-admin seulement, référents gérés par le super-admin seul.
 */

type Api = Awaited<ReturnType<Bench['start']>>;
let bench: Bench;
let api: Api;

beforeEach(async () => {
    bench = makeBench();
    api = await bench.start((app, deps) => app.use('/api/admin/privacy', createAdminPrivacyRouter(deps)));
    bench.fake.seed('user', { id: 'admin', email: 'admin@example.org', name: 'Admin' });
    bench.fake.seed('adminGrant', { userId: 'admin', grantedBy: SUPER });
    bench.fake.seed('user', { id: 'referent', email: 'ref@example.org', name: 'Réf' });
    bench.fake.seed('adminGrant', { userId: 'referent', grantedBy: SUPER });
    bench.fake.seed('privacyGrant', { userId: 'referent', grantedBy: SUPER });
    bench.fake.seed('user', { id: 'alice', email: 'alice@example.org', name: 'Alice' });
});
afterEach(() => api.close());

const P = '/api/admin/privacy';

/** Toutes les actions sensibles : méthode, chemin, corps. */
const SENSITIVE: Array<[string, string, unknown?]> = [
    ['POST', '/purge/preview', { dataTypeId: 'notifications' }],
    ['POST', '/purge/execute', { previewToken: 'x', reason: 'raison' }],
    ['GET', '/retention/ai.actionPlans'],
    ['GET', '/retention/ai.actionPlans/orgs/o1'],
    ['PUT', '/retention/ai.actionPlans', { days: 60, reason: 'raison' }],
    ['PUT', '/retention/ai.actionPlans/orgs/o1', { days: 60, reason: 'raison' }],
    ['DELETE', '/retention/ai.actionPlans', { reason: 'raison' }],
    ['DELETE', '/retention/ai.actionPlans/orgs/o1', { reason: 'raison' }],
    ['POST', '/size-study'],
    ['GET', '/size-study'],
    ['POST', '/size-study/cancel'],
    ['GET', '/requests'],
    ['POST', '/requests', { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'alice' }],
    ['GET', '/requests/r1'],
    ['PATCH', '/requests/r1', { status: 'DONE' }],
    ['POST', '/requests/r1/subject-access', { reason: 'un motif assez long' }],
    ['GET', '/requests/r1/subject'],
    ['POST', '/requests/r1/export'],
    ['POST', '/requests/r1/erase', { reason: 'raison', confirmPhrase: 'EFFACER R-1' }],
];

describe('actions sensibles : référent ou super-admin seulement', () => {
    for (const [method, path, body] of SENSITIVE) {
        test(`${method} ${path} : refusé à un simple admin, à une personne sans droit et sans identité`, async () => {
            for (const user of ['admin', 'alice', null]) {
                const res = await api.call(user, method, `${P}${path}`, body);
                expect(res.status, `${user ?? 'anonyme'}`).toBe(403);
                expect(res.body).toEqual({ error: 'referent_required' });
            }
            // Aucune trace d'effet : ni journal d'action, ni demande, ni durée réglée.
            expect(bench.fake.rows('privacyAdminLog')).toEqual([]);
            expect(bench.fake.rows('privacyRequest')).toEqual([]);
            expect(bench.fake.rows('privacyRetentionOverride')).toEqual([]);
        });

        test(`${method} ${path} : ouvert au référent et au super-admin (autre chose que 403)`, async () => {
            for (const user of ['referent', SUPER]) {
                const res = await api.call(user, method, `${P}${path}`, body);
                expect(res.status, user).not.toBe(403);
                expect(res.status, user).not.toBe(401);
            }
        });
    }
});

describe('lecture : tout admin', () => {
    test('catalog, overview, orgs, jobs, alerts, audit-log, access', async () => {
        for (const path of ['/catalog', '/catalog?format=register', '/overview', '/orgs?search=a', '/jobs', '/alerts', '/audit-log', '/access']) {
            const res = await api.call('admin', 'GET', `${P}${path}`);
            expect(res.status, path).toBe(200);
        }
    });

    test('le catalogue ne rend les failles connues (notes, gaps) qu\'au référent', async () => {
        const admin = await api.call('admin', 'GET', `${P}/catalog`);
        expect(admin.text).not.toContain('"gaps"');
        expect(admin.text).not.toContain('"notes"');
        const referent = await api.call('referent', 'GET', `${P}/catalog`);
        expect(referent.text).toContain('"notes"');
        const superAdmin = await api.call(SUPER, 'GET', `${P}/catalog`);
        expect(superAdmin.text).toContain('"notes"');
        const anonymous = await api.call(null, 'GET', `${P}/catalog`);
        expect(anonymous.text).not.toContain('"notes"');
    });

    test('« access » dit au client ce qu\'il peut faire', async () => {
        expect((await api.call('admin', 'GET', `${P}/access`)).body).toEqual({ referent: false, superAdmin: false });
        expect((await api.call('referent', 'GET', `${P}/access`)).body).toEqual({ referent: true, superAdmin: false });
        expect((await api.call(SUPER, 'GET', `${P}/access`)).body).toEqual({ referent: true, superAdmin: true });
    });

    test("le journal est en lecture seule : aucune route d'écriture, de modification ni de suppression", async () => {
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            for (const user of ['referent', SUPER]) {
                const res = await api.call(user, method, `${P}/audit-log`, {});
                expect(res.status, `${method} ${user}`).toBe(404);
            }
        }
        expect(bench.fake.rows('privacyAdminLog')).toEqual([]);
    });
});

describe('référents : le super-admin seul', () => {
    test('un admin, même référent, ne gère pas les référents', async () => {
        for (const user of ['admin', 'referent', 'alice', null]) {
            expect((await api.call(user, 'GET', `${P}/referents`)).status, String(user)).toBe(403);
            expect((await api.call(user, 'PUT', `${P}/referents/alice`)).status, String(user)).toBe(403);
            expect((await api.call(user, 'DELETE', `${P}/referents/referent`)).status, String(user)).toBe(403);
        }
        expect(bench.fake.rows('privacyGrant').map((row) => row.userId)).toEqual(['referent']);
    });

    test('le super-admin donne et retire le droit, journalisé', async () => {
        // Un compte sans rôle admin ne peut pas être référent.
        expect((await api.call(SUPER, 'PUT', `${P}/referents/alice`)).status).toBe(409);
        expect(bench.fake.rows('privacyGrant').map((row) => row.userId)).toEqual(['referent']);
        bench.fake.seed('adminGrant', { userId: 'alice', grantedBy: SUPER });
        expect((await api.call(SUPER, 'PUT', `${P}/referents/alice`)).status).toBe(204);
        expect((await api.call('alice', 'GET', `${P}/requests`)).status).toBe(200);
        expect((await api.call(SUPER, 'DELETE', `${P}/referents/alice`)).status).toBe(204);
        expect((await api.call('alice', 'GET', `${P}/requests`)).status).toBe(403);
        expect(bench.fake.rows('privacyAdminLog').map((row) => [row.action, row.subjectRef])).toEqual([['referent.grant', 'user:alice'], ['referent.revoke', 'user:alice']]);
        expect((await api.call(SUPER, 'PUT', `${P}/referents/inconnu`)).status).toBe(404);
        expect(((await api.call(SUPER, 'GET', `${P}/referents`)).body as { referents: unknown[] }).referents).toHaveLength(1);
    });
});

describe('montage dans index.ts', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');

    test('admin/privacy derrière auth, bannissement et droit admin ; me/privacy derrière auth et bannissement', () => {
        expect(index).toContain("app.use('/api/admin/privacy', authMiddleware, banMiddleware, adminMiddleware, adminPrivacyRouter);");
        // PC123 : « Mes données » est montée APRÈS l'authentification et AVANT le bannissement, et nulle part ailleurs.
        const me = index.indexOf("app.use('/api/me/privacy', mePrivacyRouter);");
        expect(me).toBeGreaterThan(index.indexOf("app.use('/api', authMiddleware);"));
        expect(me).toBeLessThan(index.indexOf("app.use('/api', banMiddleware);"));
        expect(index.split('mePrivacyRouter').length - 1).toBe(2);
        expect(index.indexOf("'/api/admin/privacy'")).toBeLessThan(index.indexOf("app.use('/api/admin', "));
    });
});

describe('retrait du rôle admin', () => {
    test('retire aussi le droit « référent données » (routes/admin.ts)', () => {
        const admin = readFileSync(new URL('./admin.ts', import.meta.url), 'utf8');
        const removal = admin.indexOf('await prisma.adminGrant.deleteMany({ where: { userId } });');
        expect(removal).toBeGreaterThan(0);
        expect(admin.slice(removal, removal + 400)).toContain('prisma.privacyGrant.deleteMany({ where: { userId } })');
    });
});

describe('flux complet : demande, fiche 48 h, export, effacement, journal', () => {
    test('de la demande à l\'effacement, par HTTP, avec le journal et la personne prévenue', async () => {
        const created = await api.call('referent', 'POST', `${P}/requests`, { type: 'ERASURE', channel: 'EMAIL', subjectUserId: 'alice' });
        expect(created.status).toBe(201);
        const { id, number } = created.body as { id: string; number: string };
        expect(number).toBe('R-1');
        // La fiche exige l'identité confirmée par la personne.
        expect((await api.call('referent', 'POST', `${P}/requests/${id}/subject-access`, { reason: 'motif suffisamment long' })).status).toBe(409);
        bench.fake.rows('privacyRequest')[0]!.status = 'IN_PROGRESS';
        expect((await api.call('referent', 'GET', `${P}/requests/${id}/subject`)).status).toBe(403);
        const opened = await api.call('referent', 'POST', `${P}/requests/${id}/subject-access`, { reason: 'motif suffisamment long' });
        expect(opened.status).toBe(200);
        expect(bench.notified[bench.notified.length - 1]).toMatchObject({ userId: 'alice' });
        const file = await api.call('referent', 'GET', `${P}/requests/${id}/subject`);
        expect(file.status).toBe(200);
        expect(file.text).not.toContain('alice@example.org');
        // L'export répond à un accès ou une portabilité, pas à un effacement.
        expect((await api.call('referent', 'POST', `${P}/requests/${id}/export`)).status).toBe(409);
        const access = (await api.call('referent', 'POST', `${P}/requests`, { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'alice' })).body as { id: string };
        bench.fake.rows('privacyRequest')[1]!.status = 'IN_PROGRESS';
        const exported = await api.call('referent', 'POST', `${P}/requests/${access.id}/export`);
        expect(exported.status).toBe(202);
        await bench.flush();
        expect(bench.fake.rows('privacyExport')[0]).toMatchObject({ userId: 'alice', status: 'READY' });
        // Jamais livré à l'équipe : l'e-mail part vers la personne.
        expect(bench.sent[bench.sent.length - 1]!.to).toBe('alice@example.org');
        expect((await api.call('referent', 'POST', `${P}/requests/${id}/erase`, { reason: 'demande de la personne', confirmPhrase: 'faux' })).status).toBe(400);
        expect(bench.erased).toEqual([]);
        expect((await api.call('referent', 'POST', `${P}/requests/${id}/erase`, { reason: 'demande de la personne', confirmPhrase: 'EFFACER R-1' })).status).toBe(200);
        expect(bench.erased).toEqual(['alice']);
        const log = (await api.call('admin', 'GET', `${P}/audit-log`)).body as { items: Array<{ action: string; subjectRef: string | null }> };
        expect(log.items.map((item) => item.action).sort()).toEqual(['erase.execute', 'export.start', 'request.create', 'request.create', 'subject.open', 'subject.view']);
        expect(JSON.stringify(log)).not.toContain('alice');
    });

    test('demande inconnue : 404 ; entrée invalide : 400', async () => {
        expect((await api.call('referent', 'GET', `${P}/requests/inconnue`)).status).toBe(404);
        expect((await api.call('referent', 'POST', `${P}/requests`, { type: 'X', channel: 'EMAIL', subjectUserId: 'alice' })).status).toBe(400);
        expect((await api.call('referent', 'PATCH', `${P}/requests/inconnue`, { status: 'DONE' })).status).toBe(404);
    });
});

describe('étude de taille précise (PC125)', () => {
    test('lancer, suivre, annuler : référent seulement ; une seule à la fois ; journalisé', async () => {
        const started = await api.call('referent', 'POST', `${P}/size-study`);
        expect(started.status).toBe(202);
        expect((await api.call('referent', 'POST', `${P}/size-study`)).status).toBe(409);
        const running = (await api.call('referent', 'GET', `${P}/size-study`)).body as { study: { status: string } };
        expect(running.study.status).toBe('RUNNING');
        expect((await api.call('admin', 'GET', `${P}/size-study`)).status).toBe(403);
        expect((await api.call('referent', 'POST', `${P}/size-study/cancel`)).status).toBe(202);
        await bench.flush();
        const done = (await api.call('referent', 'GET', `${P}/size-study`)).body as { study: { status: string } };
        expect(done.study.status).toBe('CANCELED');
        expect((await api.call('referent', 'POST', `${P}/size-study/cancel`)).status).toBe(409);
        expect(bench.fake.rows('privacyAdminLog').map((row) => row.action)).toEqual(['study.start', 'study.cancel', 'study.finish']);
    });
});

describe('purge manuelle et durées, par HTTP', () => {
    test('aperçu puis exécution, avec journal ; un simple admin ne peut ni l\'un ni l\'autre', async () => {
        const old = new Date(bench.fake.now().getTime() - 200 * DAY_MS);
        bench.fake.seed('notification', { id: 'n1', userId: 'alice', type: 'MESSAGE', title: 't', body: 'b', isRead: false, createdAt: old });
        const preview = await api.call('referent', 'POST', `${P}/purge/preview`, { dataTypeId: 'notifications' });
        expect(preview.status).toBe(200);
        const { previewToken, count } = preview.body as { previewToken: string; count: number };
        expect(count).toBe(1);
        expect((await api.call('admin', 'POST', `${P}/purge/execute`, { previewToken, reason: 'nettoyage demandé' })).status).toBe(403);
        expect(bench.fake.rows('notification')).toHaveLength(1);
        const executed = await api.call('referent', 'POST', `${P}/purge/execute`, { previewToken, reason: 'nettoyage demandé' });
        expect(executed.body).toEqual({ deleted: 1, remaining: 0 });
        expect(bench.fake.rows('notification')).toHaveLength(0);
        expect((await api.call('referent', 'POST', `${P}/purge/execute`, { previewToken: 'faux', reason: 'nettoyage demandé' })).status).toBe(409);
        expect((await api.call('referent', 'POST', `${P}/purge/preview`, {})).status).toBe(400);
    });

    test('durée : raccourcir demande la confirmation, allonger non', async () => {
        const first = await api.call('referent', 'PUT', `${P}/retention/ai.actionPlans`, { days: 10, reason: 'raccourcir' });
        expect(first.status).toBe(200);
        const preview = first.body as { status: string; previewToken: string };
        expect(preview.status).toBe('preview_required');
        const saved = await api.call('referent', 'PUT', `${P}/retention/ai.actionPlans`, { days: 10, reason: 'raccourcir', previewToken: preview.previewToken });
        expect(saved.body).toEqual({ status: 'saved', days: 10 });
        expect((await api.call('referent', 'PUT', `${P}/retention/notifications`, { days: 10, reason: 'décidée' })).status).toBe(403);
        expect((await api.call('referent', 'PUT', `${P}/retention/ai.actionPlans`, { days: 9999, reason: 'trop long' })).status).toBe(400);
        expect((await api.call('referent', 'DELETE', `${P}/retention/ai.actionPlans`, { reason: 'retour' })).status).toBe(200);
        expect(((await api.call('referent', 'DELETE', `${P}/retention/ai.actionPlans`, { reason: 'retour' })).body as { status: string }).status).toBe('reset');
    });
});

describe('réauthentification récente (PC167) : en-tête X-Synco-Reauth + auth_time ≤ 5 min', () => {
    const DESTRUCTIVE: Array<[string, string, unknown?]> = [
        ['POST', '/purge/execute', { previewToken: 'x', reason: 'raison' }],
        ['PUT', '/retention/ai.actionPlans', { days: 60, reason: 'raison' }],
        ['PUT', '/retention/ai.actionPlans/orgs/o1', { days: 60, reason: 'raison' }],
        ['DELETE', '/retention/ai.actionPlans', { reason: 'raison' }],
        ['DELETE', '/retention/ai.actionPlans/orgs/o1', { reason: 'raison' }],
        ['POST', '/requests/r1/subject-access', { reason: 'un motif assez long' }],
        ['POST', '/requests/r1/export'],
        ['POST', '/requests/r1/erase', { reason: 'raison', confirmPhrase: 'EFFACER R-1' }],
    ];
    const nowS = (): number => Math.floor(bench.fake.now().getTime() / 1000);
    const hdr = (authTime?: number): Record<string, string> => ({ 'x-synco-reauth': '1', ...(authTime === undefined ? {} : { 'x-auth-time': String(authTime) }) });

    for (const [method, path, body] of DESTRUCTIVE) {
        test(`${method} ${path} : jeton sans auth_time ou ancien refusé (401 reauth_required), récent accepté`, async () => {
            for (const headers of [hdr(), hdr(nowS() - 301), hdr(nowS() - 3600), hdr(nowS() + 3600)]) {
                const res = await api.call('referent', method, `${P}${path}`, body, headers);
                expect(res.status, JSON.stringify(headers)).toBe(401);
                expect(res.body).toEqual({ error: 'reauth_required' });
            }
            const fresh = await api.call('referent', method, `${P}${path}`, body, hdr(nowS() - 10));
            expect(fresh.body).not.toEqual({ error: 'reauth_required' });
            // Sans l'en-tête, rien n'est exigé ici (l'app ne l'envoie que pour un coffre sans interaction).
            const plain = await api.call('referent', method, `${P}${path}`, body);
            expect(plain.body).not.toEqual({ error: 'reauth_required' });
        });

        test(`${method} ${path} : un non-référent reçoit referent_required avant tout contrôle d'auth_time`, async () => {
            const res = await api.call('admin', method, `${P}${path}`, body, hdr());
            expect(res.status).toBe(403);
            expect(res.body).toEqual({ error: 'referent_required' });
        });
    }

    test('les lectures et l\'aperçu ne demandent pas de réauthentification', async () => {
        const res = await api.call('referent', 'POST', `${P}/purge/preview`, { dataTypeId: 'notifications' }, hdr());
        expect(res.body).not.toEqual({ error: 'reauth_required' });
    });

    test('CORS : l\'en-tête X-Synco-Reauth est autorisé', () => {
        expect(readFileSync(new URL('../index.ts', import.meta.url), 'utf8')).toContain("'X-Synco-Reauth'");
    });
});
