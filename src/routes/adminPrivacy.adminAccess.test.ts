import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createAdminMiddleware } from '../middleware/adminMiddleware.js';
import { createAdminPrivacyRouter } from './adminPrivacy.js';
import { SUPER, makeBench, type Bench } from './privacyRoutesTestkit.js';

/**
 * Le VRAI adminMiddleware (même code qu'en production, seule la recherche de AdminGrant est injectée) devant le
 * routeur RGPD : un compte sans AdminGrant est refusé partout, un admin non référent passe l'accès mais pas les
 * actions sensibles (R11 §4.1).
 */
type Api = Awaited<ReturnType<Bench['start']>>;
let api: Api;
const GRANTED = new Set<string>(['admin']);

beforeEach(async () => {
    const bench = makeBench();
    api = await bench.start((app, deps) => app.use('/api/admin/privacy',
        createAdminMiddleware({ superAdminId: SUPER, hasGrant: async (id) => GRANTED.has(id) }), createAdminPrivacyRouter(deps)));
});
afterEach(() => api.close());

const P = '/api/admin/privacy';

describe('adminMiddleware devant /api/admin/privacy', () => {
    test('un utilisateur sans AdminGrant reçoit 403 sur la lecture et sur une action sensible', async () => {
        for (const [method, path, body] of [
            ['GET', '/catalog'], ['GET', '/access'], ['POST', '/purge/execute', { previewToken: 'x', reason: 'raison' }],
            ['POST', '/requests/r1/erase', { reason: 'raison', confirmPhrase: 'EFFACER R-1' }],
        ] as Array<[string, string, unknown?]>) {
            const res = await api.call('alice', method, `${P}${path}`, body);
            expect(res.status, `${method} ${path}`).toBe(403);
            expect(res.body).toEqual({ error: 'Accès administrateur refusé' });
        }
    });

    test('sans identité : 401', async () => {
        expect((await api.call(null, 'GET', `${P}/catalog`)).status).toBe(401);
    });

    test('un admin non référent lit, mais ses actions sensibles restent refusées', async () => {
        expect((await api.call('admin', 'GET', `${P}/catalog`)).status).toBe(200);
        const res = await api.call('admin', 'POST', `${P}/purge/execute`, { previewToken: 'x', reason: 'raison' });
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ error: 'referent_required' });
    });

    test('le super-admin entre sans AdminGrant', async () => {
        expect((await api.call(SUPER, 'GET', `${P}/catalog`)).status).toBe(200);
    });
});
