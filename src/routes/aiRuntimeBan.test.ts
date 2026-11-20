import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';

/**
 * Q17 = C (L03c) — câblage du bannissement d'un UTILISATEUR dans le code qui exige une base (lu comme
 * texte, comme aiRuntimeMounts.test.ts) :
 *   - `POST /api/admin/users/:id/ban` appelle `onUserBanned(userId)` (révocation de ses délégations)
 *     APRÈS avoir écrit `bannedAt` et invalidé le cache du bannissement ;
 *   - les routes utilisateur du mode runtime sont montées APRÈS `app.use('/api', banMiddleware)` :
 *     un compte banni ne peut ni déléguer, ni basculer, ni obtenir de ticket.
 * La logique elle-même (révocation, second verrou, contrôle métier) est testée sans base dans
 * runtimePolicyEnforcement.test.ts, runtimeChannelE2e.test.ts et runtimeChannelL03.test.ts.
 */

const SRC = new URL('../', import.meta.url).pathname;

function block(source: string, start: string, end: string): string {
    const from = source.indexOf(start);
    expect(from).toBeGreaterThanOrEqual(0);
    const to = source.indexOf(end, from + start.length);
    return source.slice(from, to < 0 ? undefined : to);
}

describe('bannissement d’un utilisateur et mode runtime (Q17)', () => {
    test('la route de bannissement révoque les délégations après avoir écrit bannedAt et invalidé le cache', () => {
        const admin = readFileSync(`${SRC}routes/admin.ts`, 'utf8');
        const ban = block(admin, "router.post('/users/:id/ban'", "router.delete('/users/:id/ban'");
        const write = ban.indexOf('bannedAt,');
        const invalidate = ban.indexOf('invalidateBanState(userId)');
        const revoke = ban.indexOf('await onUserBanned(userId)');
        expect(write).toBeGreaterThan(0);
        expect(invalidate).toBeGreaterThan(write);
        expect(revoke).toBeGreaterThan(invalidate);
    });

    test('les routes utilisateur du mode runtime passent par banMiddleware', () => {
        const index = readFileSync(`${SRC}index.ts`, 'utf8');
        const ban = index.indexOf("app.use('/api', banMiddleware);");
        const mount = index.indexOf('mountAiRuntimeUserRoutes(app);');
        expect(ban).toBeGreaterThan(0);
        expect(mount).toBeGreaterThan(ban);
    });
});
