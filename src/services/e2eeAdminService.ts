import { prisma } from '@/lib/prisma.js';
import { migrationSchedule } from '@/utils/e2eeMigration.js';
import { e2eeVersionOf, type E2eeVersion } from '@/utils/e2eeVersion.js';
import { normalizeText } from '@/services/orgMemberSearch.js';
import { sendEmail } from '@/services/emailService.js';
import { buildE2eeMigrationReminderEmail, E2EE_MIGRATION_REMINDER } from '@/services/securityEmails.js';

/**
 * Suivi de la migration E2EE v5 pour les administrateurs Synco (D12). La version se calcule sans secret (D9). `pinSalt`
 * et les clés sont chiffrés au repos : le filtre par version et la recherche se font donc en mémoire, par lots triés par
 * identifiant ; « v5 » et « sans chiffrement » se filtrent en base.
 */
export const VERSIONS: readonly E2eeVersion[] = ['none', 'legacy', 'v2', 'v3', 'v4', 'v5'];
export const USERS_PAGE = 25;
const BATCH = 500;
/** Lignes lues au plus par requête : au-delà, la page rendue est partielle et `next` permet de continuer. */
const MAX_SCAN = 10_000;
export const REMIND_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const TOTALS_TTL_MS = 60_000;

const rowSelect = {
    id: true, name: true, email: true, avatarUrl: true, pinSalt: true, publicKey: true, publicSignKey: true,
    e2eeV5At: true, e2eeMigrationRemindedAt: true, e2eeMigrationForcedAt: true, bannedAt: true,
} as const;

/** Filtre exact possible en base (null n'est pas chiffré) ; sinon, restreint aux candidats. */
function versionWhere(version?: E2eeVersion) {
    if (!version) return {};
    if (version === 'v5') return { e2eeV5At: { not: null } };
    if (version === 'none') return { pinSalt: null };
    return { e2eeV5At: null, pinSalt: { not: null } };
}

let totalsCache: { at: number; totals: Record<E2eeVersion, number> } | null = null;
export const clearTotalsCache = () => { totalsCache = null; };

async function versionTotals(now: number): Promise<Record<E2eeVersion, number>> {
    if (totalsCache && now - totalsCache.at < TOTALS_TTL_MS) return totalsCache.totals;
    const totals = Object.fromEntries(VERSIONS.map((v) => [v, 0])) as Record<E2eeVersion, number>;
    [totals.v5, totals.none] = await Promise.all([
        prisma.user.count({ where: { e2eeV5At: { not: null } } }),
        prisma.user.count({ where: { e2eeV5At: null, pinSalt: null } }),
    ]);
    let after: string | undefined;
    for (;;) {
        const rows = await prisma.user.findMany({
            where: { e2eeV5At: null, pinSalt: { not: null }, ...(after ? { id: { gt: after } } : {}) },
            select: { id: true, pinSalt: true }, orderBy: { id: 'asc' }, take: BATCH,
        });
        for (const r of rows) totals[e2eeVersionOf(r.pinSalt, null, null)]++;
        if (rows.length < BATCH) break;
        after = rows[rows.length - 1]!.id;
    }
    totalsCache = { at: now, totals };
    return totals;
}

export async function e2eeOverview(now = Date.now()) {
    const totals = await versionTotals(now);
    return { ...migrationSchedule(now), totals, total: VERSIONS.reduce((n, v) => n + totals[v], 0) };
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

export async function listE2eeUsers(input: { q?: string; version?: E2eeVersion; cursor?: string }) {
    const q = normalizeText((input.q ?? '').trim());
    const users: Array<{ id: string; name: string; email: string; avatarUrl: string | null; version: E2eeVersion; remindedAt: string | null; forced: boolean }> = [];
    let after = input.cursor;
    for (let scanned = 0; scanned < MAX_SCAN; scanned += BATCH) {
        const rows = await prisma.user.findMany({
            where: { ...versionWhere(input.version), ...(after ? { id: { gt: after } } : {}) },
            select: rowSelect, orderBy: { id: 'asc' }, take: BATCH,
        });
        for (const r of rows) {
            const version = e2eeVersionOf(r.pinSalt, r.publicKey, r.publicSignKey);
            const matches = (!input.version || version === input.version) && (!q || [r.name ?? '', r.email ?? ''].some((f) => normalizeText(f).includes(q)));
            if (matches) {
                if (users.length === USERS_PAGE) return { users, next: after ?? null };
                users.push({ id: r.id, name: r.name ?? '', email: r.email ?? '', avatarUrl: r.avatarUrl, version, remindedAt: iso(r.e2eeMigrationRemindedAt), forced: r.e2eeMigrationForcedAt !== null });
            }
            after = r.id;
        }
        if (rows.length < BATCH) return { users, next: null };
    }
    return { users, next: after ?? null };
}

export async function e2eeUserDetail(id: string, now = Date.now()) {
    const [user, devices, preparedDevices] = await Promise.all([
        prisma.user.findUnique({ where: { id }, select: rowSelect }),
        prisma.userDevice.count({ where: { userId: id } }),
        prisma.userDevice.count({ where: { userId: id, pqPublicKey: { not: null } } }),
    ]);
    if (!user) return null;
    const reminded = user.e2eeMigrationRemindedAt?.getTime();
    const again = reminded !== undefined && reminded + REMIND_COOLDOWN_MS > now ? new Date(reminded + REMIND_COOLDOWN_MS).toISOString() : null;
    return {
        id: user.id, name: user.name ?? '', email: user.email ?? '', avatarUrl: user.avatarUrl,
        version: e2eeVersionOf(user.pinSalt, user.publicKey, user.publicSignKey),
        v5At: iso(user.e2eeV5At), devices, preparedDevices, banned: user.bannedAt !== null,
        remindedAt: iso(user.e2eeMigrationRemindedAt), nextReminderAt: again, forcedAt: iso(user.e2eeMigrationForcedAt),
        ...migrationSchedule(now),
    };
}

type ActionResult = { ok: true } | { ok: false; status: number; reason: 'not_found' | 'migration_closed' | 'nothing_to_migrate' | 'reminded_recently' };

/** Un compte v5, sans chiffrement configuré ou banni n'a rien à migrer. */
async function migratable(id: string, now: number): Promise<ActionResult> {
    const user = await prisma.user.findUnique({ where: { id }, select: rowSelect });
    if (!user) return { ok: false, status: 404, reason: 'not_found' };
    if (!migrationSchedule(now).open) return { ok: false, status: 409, reason: 'migration_closed' };
    const version = e2eeVersionOf(user.pinSalt, user.publicKey, user.publicSignKey);
    return version === 'none' || version === 'v5' || user.bannedAt ? { ok: false, status: 409, reason: 'nothing_to_migrate' } : { ok: true };
}

export async function remindMigration(id: string, now = Date.now()): Promise<ActionResult> {
    const can = await migratable(id, now);
    if (!can.ok) return can;
    // Réservation atomique : deux administrateurs qui cliquent ensemble n'envoient qu'un rappel.
    const { count } = await prisma.user.updateMany({
        where: { id, OR: [{ e2eeMigrationRemindedAt: null }, { e2eeMigrationRemindedAt: { lte: new Date(now - REMIND_COOLDOWN_MS) } }] },
        data: { e2eeMigrationRemindedAt: new Date(now) },
    });
    if (count === 0) return { ok: false, status: 429, reason: 'reminded_recently' };

    const schedule = migrationSchedule(now);
    const { title, body } = E2EE_MIGRATION_REMINDER(schedule.deadline!, schedule.deadlinePassed);
    await prisma.notification.create({ data: { userId: id, senderId: id, type: 'CUSTOM', title, body } });
    const user = await prisma.user.findUnique({ where: { id }, select: { email: true } });
    if (user?.email) {
        sendEmail({ to: user.email, ...buildE2eeMigrationReminderEmail(schedule.deadline!, schedule.deadlinePassed) })
            .catch(() => console.error('[E2EE v5] e-mail de rappel non envoyé'));
    }
    return { ok: true };
}

/** Forcer (D13) : l'écran s'affichera sans « Plus tard ». Personne d'autre que l'utilisateur ne migre ses clés. */
export async function setMigrationForced(id: string, forced: boolean, now = Date.now()): Promise<ActionResult> {
    if (!forced) {
        const { count } = await prisma.user.updateMany({ where: { id }, data: { e2eeMigrationForcedAt: null } });
        return count ? { ok: true } : { ok: false, status: 404, reason: 'not_found' };
    }
    const can = await migratable(id, now);
    if (!can.ok) return can;
    await prisma.user.updateMany({ where: { id, e2eeMigrationForcedAt: null }, data: { e2eeMigrationForcedAt: new Date(now) } });
    return { ok: true };
}
