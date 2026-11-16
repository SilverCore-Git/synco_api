import { Router, Request, Response } from 'express';
import { readFileSync } from 'fs';
import path from 'path';
import { prisma } from '@/lib/prisma.js';
import { cdnConfig } from '@/cdn/cdnConfig.js';
import { getAdminClient } from '@/lib/keycloak.js';

/**
 * GET /api/system/info — état des services vus par l'API, pour la vue
 * « Développeur » cachée des paramètres utilisateur (synco_app).
 *
 * Authentifié (monté après authMiddleware) : versions et états ne sont pas
 * exposés publiquement. Le résultat est mis en cache quelques secondes pour
 * qu'un utilisateur qui rafraîchit la vue en boucle ne martèle ni Keycloak
 * (authentification client_credentials à chaque essai de version) ni le CDN.
 */

const router = Router();

const PROBE_TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 15_000;
const startedAt = new Date();

type ServiceStatus = 'up' | 'down' | 'unconfigured';

interface ServiceInfo {
    status: ServiceStatus;
    latencyMs: number | null;
    version: string | null;
    url?: string | null;
    error?: string;
}

export interface SystemInfo {
    api: {
        version: string;
        commit: string | null;
        builtAt: string | null;
        startedAt: string;
        uptimeSeconds: number;
        runtime: string;
        environment: string;
    };
    database: ServiceInfo;
    keycloak: ServiceInfo & { realm: string | null };
    cdn: ServiceInfo & { commit: string | null };
    checkedAt: string;
}

function readPackageVersion(): string {
    try {
        const pkg = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version?: string };
        return pkg.version ?? 'inconnue';
    } catch {
        return 'inconnue';
    }
}

// La version applicative vient de la CI (APP_VERSION) ; à défaut, celle du package.json.
const API_VERSION = process.env.APP_VERSION?.trim() || readPackageVersion();

const errorLabel = (e: unknown): string =>
    e instanceof Error ? (e.name === 'TimeoutError' || e.name === 'AbortError' ? 'délai dépassé' : e.message) : String(e);

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; latencyMs: number }> {
    const start = performance.now();
    const value = await fn();
    return { value, latencyMs: Math.round(performance.now() - start) };
}

async function probeDatabase(): Promise<ServiceInfo> {
    try {
        const { latencyMs } = await timed(() => prisma.user.findFirst({ select: { id: true } }));
        return { status: 'up', latencyMs, version: null };
    } catch (e) {
        return { status: 'down', latencyMs: null, version: null, error: errorLabel(e) };
    }
}

/**
 * Keycloak n'expose sa version que dans /admin/serverinfo, réservé aux comptes de service
 * autorisés à lire les infos du serveur : sans ce droit, la version reste `null` et seul
 * l'état (document OpenID du realm) est rapporté.
 */
async function keycloakVersion(): Promise<string | null> {
    try {
        const client = await getAdminClient();
        const info = await client.serverInfo.find();
        return info.systemInfo?.version ?? null;
    } catch {
        return null;
    }
}

async function probeKeycloak(): Promise<SystemInfo['keycloak']> {
    const base = process.env.KEYCLOAK_URL?.trim();
    const realm = process.env.KEYCLOAK_REALM?.trim() || null;
    if (!base || !realm) return { status: 'unconfigured', latencyMs: null, version: null, url: base ?? null, realm };
    try {
        const { value: res, latencyMs } = await timed(() =>
            fetch(`${base}/realms/${encodeURIComponent(realm)}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }));
        if (!res.ok) return { status: 'down', latencyMs, version: null, url: base, realm, error: `HTTP ${res.status}` };
        return { status: 'up', latencyMs, version: await keycloakVersion(), url: base, realm };
    } catch (e) {
        return { status: 'down', latencyMs: null, version: null, url: base, realm, error: errorLabel(e) };
    }
}

async function probeCdn(): Promise<SystemInfo['cdn']> {
    let url: string;
    try {
        url = cdnConfig().publicUrl;
    } catch {
        return { status: 'unconfigured', latencyMs: null, version: null, commit: null, url: null };
    }
    try {
        const { value: res, latencyMs } = await timed(() => fetch(`${url}/healthz`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }));
        // Version et commit en en-têtes : le corps de /healthz reste « ok » pour les sondes existantes.
        const version = res.headers.get('x-synco-version');
        const commit = res.headers.get('x-synco-commit');
        if (!res.ok) return { status: 'down', latencyMs, version, commit, url, error: `HTTP ${res.status}` };
        return { status: 'up', latencyMs, version, commit, url };
    } catch (e) {
        return { status: 'down', latencyMs: null, version: null, commit: null, url, error: errorLabel(e) };
    }
}

let cache: { at: number; value: Promise<SystemInfo> } | null = null;

async function collect(): Promise<SystemInfo> {
    const [database, keycloak, cdn] = await Promise.all([probeDatabase(), probeKeycloak(), probeCdn()]);
    return {
        api: {
            version: API_VERSION,
            commit: process.env.GIT_SHA?.trim() || null,
            builtAt: process.env.BUILD_DATE?.trim() || null,
            startedAt: startedAt.toISOString(),
            uptimeSeconds: Math.round(process.uptime()),
            runtime: typeof Bun !== 'undefined' ? `Bun ${Bun.version}` : `Node ${process.version}`,
            environment: process.env.NODE_ENV || 'development',
        },
        database,
        keycloak,
        cdn,
        checkedAt: new Date().toISOString(),
    };
}

router.get('/info', async (_req: Request, res: Response): Promise<void> => {
    const now = Date.now();
    if (!cache || now - cache.at > CACHE_TTL_MS) {
        cache = { at: now, value: collect() };
    }
    try {
        const info = await cache.value;
        // L'uptime reste exact même servi depuis le cache.
        res.json({ ...info, api: { ...info.api, uptimeSeconds: Math.round(process.uptime()) } });
    } catch (e) {
        cache = null;
        console.error('[system/info]', e);
        res.status(500).json({ error: 'Impossible de collecter les informations système' });
    }
});

export default router;
