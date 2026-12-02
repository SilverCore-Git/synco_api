import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express, { Router, type Express, type RequestHandler } from 'express';
import { readFileSync } from 'fs';
import type { Server } from 'http';
import {
    isAiRuntimeChannelApiPath,
    mountAiRuntimeBeforeAuth,
    mountAiRuntimeUserRoutes,
    type AiRuntimeUserRouters,
} from './aiRuntimeMounts.js';
import { createRuntimeInternalRouter, type RuntimeInternalRouters } from './runtimeInternal/index.js';

/**
 * Socle L02/L03 — montage des routes du Synco AI Runtime.
 *
 * Sans base ni réseau : on reconstruit l'ordre RÉEL des montages de src/index.ts (lu comme texte),
 * en remplaçant chaque routeur existant par une « sentinelle » qui répond, pour chacune de ses
 * routes déclarées (`router.get('/…')`…), le nom de son fichier ; aux deux points d'appel du socle
 * on appelle les VRAIES fonctions de montage avec des routeurs « sondes » qui déclarent toutes les
 * routes prévues par la spec (04 §4, SYNCOAI_REFONTE_FEATURE.md §4.1). On vérifie alors :
 *   - chaque route existante est servie par son routeur existant (aucune n'est masquée) ;
 *   - chaque route prévue atteint le routeur de son lot (aucune n'est masquée par l'existant) ;
 *   - le canal interne est hors Keycloak, avant les analyseurs de corps, et fermé par défaut.
 * Limite : les gardes `router.use()` des routeurs existants (appartenance à l'org) ne sont pas
 * reproduites ; elles laissent passer un membre et s'appliquent aussi aux nouvelles routes.
 */

const SRC = new URL('../', import.meta.url).pathname;
const indexSource = readFileSync(`${SRC}index.ts`, 'utf8');

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type RouteSpec = [Method, string];

// ---- Routes prévues, par routeur propriétaire (chemins relatifs au point de montage) ----

const USER_SPEC: Record<keyof AiRuntimeUserRouters, { owner: string; prefix: string; routes: RouteSpec[] }> = {
    sessions: {
        owner: 'L03:aiRuntimeSessions',
        prefix: '/api/orgs/o1/ai/sessions/s1',
        routes: [['get', '/key'], ['post', '/switch-to-runtime'], ['post', '/switch-to-local'], ['post', '/inbox']],
    },
    delegations: {
        owner: 'L03:aiRuntimeDelegations',
        prefix: '/api/orgs/o1/ai/runtime/delegations',
        routes: [
            ['post', '/'], ['get', '/current'], ['get', '/current/missing'], ['delete', '/current'],
            ['post', '/:delegationId/entries'], ['delete', '/:delegationId'], ['get', '/:delegationId/mandate'],
        ],
    },
    admin: {
        owner: 'L02:aiRuntimeAdmin',
        prefix: '/api/orgs/o1/ai/runtime',
        routes: [['get', '/'], ['post', '/'], ['delete', '/'], ['post', '/threads/:threadId/key-envelope/reset']],
    },
    policies: {
        owner: 'L03h:aiFeaturePolicies',
        prefix: '/api/orgs/o1/ai/feature-policies',
        routes: [
            ['get', '/'], ['get', '/me'], ['put', '/me/:feature/opt-in'], ['delete', '/me/:feature/opt-in'], ['put', '/:feature'],
            ['get', '/:feature/members'], ['post', '/:feature/members'], ['post', '/:feature/members/remove'], ['get', '/:feature/events'],
        ],
    },
    plans: {
        owner: 'L13b:aiRuntimePlansSummary',
        prefix: '/api/orgs/o1/ai/plans',
        routes: [['get', '/summary']],
    },
    memory: {
        owner: 'L17:aiMemory',
        prefix: '/api/orgs/o1/ai/memory',
        routes: [['get', '/key'], ['post', '/key'], ['get', '/entries'], ['put', '/entries/:id'], ['post', '/entries/:id/keep'], ['delete', '/entries/:id'], ['delete', '/']],
    },
    personalProviders: {
        owner: 'L17:aiPersonalProviders',
        prefix: '/api/orgs/o1/ai/personal-providers',
        routes: [
            ['get', '/'], ['post', '/'], ['get', '/admin'], ['get', '/:id/secret'], ['patch', '/:id'], ['delete', '/:id'],
            ['post', '/:id/block'], ['post', '/:id/unblock'],
        ],
    },
    modelGrants: {
        owner: 'L17:aiModelGrants',
        prefix: '/api/orgs/o1/ai',
        routes: [
            ['post', '/sessions/:sessionId/model-grants'], ['delete', '/sessions/:sessionId/model-grants/:id'],
            ['get', '/model-grants'], ['delete', '/model-grants/:id'],
        ],
    },
    tickets: {
        owner: 'L02:aiRuntimeTickets',
        prefix: '/api/orgs/o1/ai',
        routes: [['post', '/gateway-ticket'], ['post', '/sessions/:sessionId/runtime-ticket']],
    },
};

const CHANNEL_SPEC: Record<keyof RuntimeInternalRouters, { owner: string; routes: RouteSpec[] }> = {
    runtime: {
        owner: 'L02:runtimeInternal/runtime',
        routes: [
            ['post', '/register'], ['post', '/unpair'], ['get', '/stream'], ['get', '/llm-policy'],
            ['post', '/metrics'], ['post', '/tickets/llm'],
        ],
    },
    delegations: {
        owner: 'L03:runtimeInternal/delegations',
        routes: [
            ['get', '/delegations'], ['get', '/delegations/:delegationId/entries'],
            ['post', '/delegations/:delegationId/status'], ['post', '/delegations/:delegationId/entries'],
            ['get', '/users/:userId/sign-key'], ['get', '/authorizations'],
        ],
    },
    conversations: {
        owner: 'L03:runtimeInternal/conversations',
        routes: [
            ['get', '/conversations'], ['get', '/conversations/:sessionId'],
            ['post', '/conversations/:sessionId/lease'], ['delete', '/conversations/:sessionId/lease'],
            ['put', '/conversations/:sessionId/transcript'], ['post', '/conversations/:sessionId/status'],
            ['get', '/conversations/:sessionId/inbox'], ['post', '/conversations/:sessionId/inbox'],
            ['get', '/conversations/:sessionId/tools'], ['post', '/conversations/:sessionId/tools/:name/execute'],
            ['post', '/conversations/:sessionId/push'],
        ],
    },
    memory: {
        owner: 'L17:runtimeInternal/memory',
        routes: [['get', '/conversations/:sessionId/memory']],
    },
    modelGrants: {
        owner: 'L17:runtimeInternal/modelGrants',
        routes: [['get', '/conversations/:sessionId/model-grants'], ['post', '/conversations/:sessionId/model-grants/:id/consume']],
    },
    e2ee: {
        owner: 'L03:runtimeInternal/e2ee',
        routes: [
            ['get', '/e2ee/threads/:threadId/messages'], ['get', '/e2ee/search-index/workspace/:workspaceId'],
            ['get', '/e2ee/members/keys'], ['post', '/e2ee/threads'], ['post', '/e2ee/threads/:threadId/key-envelope'],
            ['post', '/e2ee/threads/:threadId/key-envelope/repose'],
            ['post', '/e2ee/cdn/uploads'],
        ],
    },
};

const TICKET_KEYS_OWNER = 'L02:aiTicketKeys';

// ---- Outils ----

/** Chemin concret : `:param` → valeur fixe, groupes optionnels `{…}` retirés, `*joker` → segment. */
function concrete(path: string): string {
    return path
        .replace(/\{[^}]*\}/g, '')
        .replace(/:([A-Za-z0-9_]+)/g, (_m, name: string) => `v-${name}`)
        .replace(/\*[A-Za-z0-9_]+/g, 'x');
}

function join(prefix: string, path: string): string {
    if (path === '/') return prefix;
    return `${prefix}${path}`;
}

function owned(owner: string): RequestHandler {
    return (_req, res) => {
        res.json({ owner });
    };
}

function probe(owner: string, routes: RouteSpec[]): Router {
    const router = Router({ mergeParams: true });
    for (const [method, path] of routes) router[method](path, owned(owner));
    return router;
}

function userProbes(): AiRuntimeUserRouters {
    return {
        sessions: probe(USER_SPEC.sessions.owner, USER_SPEC.sessions.routes),
        delegations: probe(USER_SPEC.delegations.owner, USER_SPEC.delegations.routes),
        admin: probe(USER_SPEC.admin.owner, USER_SPEC.admin.routes),
        policies: probe(USER_SPEC.policies.owner, USER_SPEC.policies.routes),
        plans: probe(USER_SPEC.plans.owner, USER_SPEC.plans.routes),
        memory: probe(USER_SPEC.memory.owner, USER_SPEC.memory.routes),
        personalProviders: probe(USER_SPEC.personalProviders.owner, USER_SPEC.personalProviders.routes),
        modelGrants: probe(USER_SPEC.modelGrants.owner, USER_SPEC.modelGrants.routes),
        tickets: probe(USER_SPEC.tickets.owner, USER_SPEC.tickets.routes),
    };
}

function channelProbes(): RuntimeInternalRouters {
    return {
        runtime: probe(CHANNEL_SPEC.runtime.owner, CHANNEL_SPEC.runtime.routes),
        delegations: probe(CHANNEL_SPEC.delegations.owner, CHANNEL_SPEC.delegations.routes),
        conversations: probe(CHANNEL_SPEC.conversations.owner, CHANNEL_SPEC.conversations.routes),
        e2ee: probe(CHANNEL_SPEC.e2ee.owner, CHANNEL_SPEC.e2ee.routes),
        memory: probe(CHANNEL_SPEC.memory.owner, CHANNEL_SPEC.memory.routes),
        modelGrants: probe(CHANNEL_SPEC.modelGrants.owner, CHANNEL_SPEC.modelGrants.routes),
    };
}

const passThrough: RequestHandler = (_req, _res, next) => next();

// ---- Lecture de index.ts ----

/** Import des routeurs : identifiant → fichier source (relatif à src/). */
const routerFiles = new Map<string, string>();
for (const m of indexSource.matchAll(/^import (\w+) from '\.\/((?:routes|cdn)\/[\w./]+)\.js';$/gm)) {
    routerFiles.set(m[1]!, `${m[2]}.ts`);
}

interface ExistingRoute { method: Method; path: string; file: string }

function declaredRoutes(file: string): Array<{ method: Method; path: string }> {
    const text = readFileSync(`${SRC}${file}`, 'utf8');
    const out: Array<{ method: Method; path: string }> = [];
    for (const m of text.matchAll(/router\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g)) {
        out.push({ method: m[1] as Method, path: m[2]! });
    }
    return out;
}

type Step =
    | { kind: 'router'; prefix: string; file: string }
    | { kind: 'beforeAuth' }
    | { kind: 'user' };

/** Étapes de montage de index.ts, dans l'ordre du fichier. */
const steps: Step[] = [];
for (const line of indexSource.split('\n')) {
    const call = line.trim();
    if (call === 'mountAiRuntimeBeforeAuth(app);') steps.push({ kind: 'beforeAuth' });
    else if (call === 'mountAiRuntimeUserRoutes(app);') steps.push({ kind: 'user' });
    else {
        const m = /^app\.use\(\s*'([^']+)'\s*,(.*)\);\s*$/.exec(call);
        if (!m) continue;
        const last = m[2]!.split(',').pop()!.trim();
        const file = routerFiles.get(last);
        if (file) steps.push({ kind: 'router', prefix: m[1]!, file });
    }
}

const existingRoutes: ExistingRoute[] = [];

function buildApp(user: AiRuntimeUserRouters | undefined, channel: Router | undefined): Express {
    const app = express();
    for (const step of steps) {
        if (step.kind === 'beforeAuth') {
            if (channel) mountAiRuntimeBeforeAuth(app, { channel, ticketKeys: probe(TICKET_KEYS_OWNER, [['get', '/']]) });
            else mountAiRuntimeBeforeAuth(app);
        } else if (step.kind === 'user') {
            if (user) mountAiRuntimeUserRoutes(app, user);
            else mountAiRuntimeUserRoutes(app);
        } else {
            const sentinel = Router({ mergeParams: true });
            for (const r of declaredRoutes(step.file)) {
                try {
                    sentinel[r.method](r.path, owned(`existing:${step.file}`));
                } catch {
                    continue; // motif que path-to-regexp v8 refuse : non testé
                }
            }
            app.use(step.prefix, sentinel);
        }
    }
    app.use((_req, res) => {
        res.status(404).json({ owner: 'none' });
    });
    return app;
}

for (const step of steps) {
    if (step.kind !== 'router') continue;
    for (const r of declaredRoutes(step.file)) {
        existingRoutes.push({ method: r.method, path: join(step.prefix, r.path), file: step.file });
    }
}

// ---- Serveurs ----

let probed: Server;
let probedUrl: string;
let real: Server;
let realUrl: string;

async function listen(app: Express): Promise<[Server, string]> {
    const server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, () => resolve(s));
    });
    const address = server.address();
    return [server, `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`];
}

async function hit(base: string, method: Method, path: string): Promise<{ status: number; body: unknown }> {
    const res = await fetch(`${base}${path}`, { method: method.toUpperCase() });
    const text = await res.text();
    let body: unknown = text;
    try {
        body = JSON.parse(text);
    } catch {
        // corps non JSON : laissé brut
    }
    return { status: res.status, body };
}

beforeAll(async () => {
    [probed, probedUrl] = await listen(buildApp(userProbes(), createRuntimeInternalRouter(channelProbes(), [passThrough])));
    [real, realUrl] = await listen(buildApp(undefined, undefined));
});

afterAll(async () => {
    await new Promise<void>((resolve) => probed.close(() => resolve()));
    await new Promise<void>((resolve) => real.close(() => resolve()));
});

// ---- Tests ----

describe('index.ts : ordre de montage', () => {
    const at = (needle: string): number => {
        const i = indexSource.indexOf(needle);
        expect(i).toBeGreaterThanOrEqual(0);
        return i;
    };

    test('le canal interne et les clés de tickets sont montés avant les analyseurs de corps et Keycloak', () => {
        const beforeAuth = at('mountAiRuntimeBeforeAuth(app);');
        expect(beforeAuth).toBeLessThan(at('app.use(express.urlencoded('));
        expect(beforeAuth).toBeLessThan(at('app.use(express.json('));
        expect(beforeAuth).toBeLessThan(at("app.use('/api', authMiddleware);"));
        expect(beforeAuth).toBeLessThan(at("app.use('/api/orgs', authMiddleware, banMiddleware, aiProxyRouter);"));
    });

    test('les routes utilisateur sont montées juste après les routeurs IA existants', () => {
        const user = at('mountAiRuntimeUserRoutes(app);');
        expect(user).toBeGreaterThan(at("app.use('/api/orgs/:orgId/ai/sessions', aiSessionsRouter);"));
        expect(user).toBeGreaterThan(at("app.use('/api/orgs/:orgId/ai/key', aiSessionKeyRouter);"));
        expect(user).toBeGreaterThan(at("app.use('/api/orgs/:orgId/ai', aiChatRouter);"));
        expect(user).toBeGreaterThan(at("app.use('/api/orgs/:orgId/ai', authMiddleware, orgBanMiddleware, aiLimiter, aiKeySyncLimiters.perUser);"));
        expect(user).toBeLessThan(at("app.use('/api/orgs', orgsRouter);"));
    });

    test('chaque fonction de montage est appelée exactement une fois', () => {
        expect(steps.filter(s => s.kind === 'beforeAuth')).toHaveLength(1);
        expect(steps.filter(s => s.kind === 'user')).toHaveLength(1);
    });

    test('le flux WebSocket du runtime est attaché au serveur HTTP de l\'API', () => {
        expect(indexSource).toContain('attachRuntimeStream(server);');
    });

    test('la maintenance du mode runtime est démarrée avec celle du CDN', () => {
        expect(at('startAiRuntimeMaintenance();')).toBeGreaterThan(at('startCdnMaintenance();'));
    });

    test('le limiteur global /api ignore le canal interne (et seulement lui)', () => {
        expect(indexSource).toContain("skip: (req) => req.path.startsWith('/cdn/') || isAiRuntimeChannelApiPath(req.path) || isAiKeySyncExpressRequest(req),");
        expect(isAiRuntimeChannelApiPath('/runtime/v1/register')).toBe(true);
        expect(isAiRuntimeChannelApiPath('/runtime/v1')).toBe(true);
        expect(isAiRuntimeChannelApiPath('/runtime/v10/register')).toBe(false);
        expect(isAiRuntimeChannelApiPath('/orgs/o1/ai/runtime')).toBe(false);
        expect(isAiRuntimeChannelApiPath('/ai/ticket-keys')).toBe(false);
    });

    test('PC19 : synchro des clés exemptée du limiteur par IP, limitée par utilisateur après authMiddleware', () => {
        expect(at("app.use('/api', aiKeySyncLimiters.authFailures);")).toBeGreaterThan(at("app.use('/api', apiLimiter);"));
        expect(indexSource).toContain("app.use('/api/orgs/:orgId/ai', authMiddleware, orgBanMiddleware, aiLimiter, aiKeySyncLimiters.perUser);");
        expect(at("app.use('/api/orgs/:orgId/ai', authMiddleware, orgBanMiddleware, aiLimiter, aiKeySyncLimiters.perUser);"))
            .toBeLessThan(at('mountAiRuntimeUserRoutes(app);'));
    });

    test('la lecture de index.ts a bien trouvé les routeurs IA existants', () => {
        const files = new Set(existingRoutes.map(r => r.file));
        for (const f of ['routes/aiSessions.ts', 'routes/aiSessionKey.ts', 'routes/aiChat.ts', 'routes/aiProxy.ts', 'routes/orgs.ts']) {
            expect(files.has(f)).toBe(true);
        }
        expect(existingRoutes.length).toBeGreaterThan(100);
    });
});

describe('aucune route existante n\'est masquée par les routes du runtime', () => {
    test('chaque route déclarée par un routeur existant reste servie par un routeur existant', async () => {
        const masked: string[] = [];
        for (const r of existingRoutes) {
            const { body } = await hit(probedUrl, r.method, concrete(r.path));
            const owner = (body as { owner?: string } | null)?.owner ?? '';
            if (!owner.startsWith('existing:')) masked.push(`${r.method.toUpperCase()} ${r.path} (${r.file}) → ${owner || 'rien'}`);
        }
        expect(masked).toEqual([]);
    });

    test('les routes IA existantes sont servies par leur propre routeur', async () => {
        const expectations: Array<[Method, string, string]> = [
            ['get', '/api/orgs/o1/ai/sessions', 'routes/aiSessions.ts'],
            ['get', '/api/orgs/o1/ai/sessions/s1', 'routes/aiSessions.ts'],
            ['patch', '/api/orgs/o1/ai/sessions/s1', 'routes/aiSessions.ts'],
            ['delete', '/api/orgs/o1/ai/sessions/s1', 'routes/aiSessions.ts'],
            ['get', '/api/orgs/o1/ai/key', 'routes/aiSessionKey.ts'],
            ['post', '/api/orgs/o1/ai/chat', 'routes/aiChat.ts'],
            ['post', '/api/orgs/o1/ai/chat/s1/tool-result', 'routes/aiChat.ts'],
            ['get', '/api/orgs/o1/ai/tools', 'routes/aiChat.ts'],
            ['post', '/api/orgs/o1/ai/tools/list_members/execute', 'routes/aiChat.ts'],
            ['post', '/api/orgs/o1/ai/proxy', 'routes/aiProxy.ts'],
        ];
        for (const [method, path, file] of expectations) {
            expect({ path, ...(await hit(probedUrl, method, path)) }).toEqual({ path, status: 200, body: { owner: `existing:${file}` } });
        }
    });
});

describe('chaque route prévue atteint le routeur de son lot', () => {
    test('routes utilisateur (Keycloak)', async () => {
        for (const spec of Object.values(USER_SPEC)) {
            for (const [method, path] of spec.routes) {
                const url = concrete(join(spec.prefix, path));
                expect({ url, ...(await hit(probedUrl, method, url)) }).toEqual({ url, status: 200, body: { owner: spec.owner } });
            }
        }
    });

    test('clés publiques des tickets IA', async () => {
        expect(await hit(probedUrl, 'get', '/api/ai/ticket-keys')).toEqual({ status: 200, body: { owner: TICKET_KEYS_OWNER } });
    });

    test('canal interne /api/runtime/v1 (liste fermée de 04 §4)', async () => {
        for (const spec of Object.values(CHANNEL_SPEC)) {
            for (const [method, path] of spec.routes) {
                const url = concrete(`/api/runtime/v1${path}`);
                expect({ url, ...(await hit(probedUrl, method, url)) }).toEqual({ url, status: 200, body: { owner: spec.owner } });
            }
        }
    });

    test('pas de route llm-credentials (D1) ; une route hors liste répond 404 not_found sans retomber sur /api', async () => {
        for (const path of ['/api/runtime/v1/llm-credentials', '/api/runtime/v1/conversations/s1/messages', '/api/runtime/v1']) {
            expect({ path, ...(await hit(probedUrl, 'get', path)) }).toEqual({ path, status: 404, body: { error: 'not_found' } });
        }
    });
});

describe('socle réel : canal fermé par défaut, routeurs des lots montés', () => {
    test('toute requête du canal interne, connue ou non, est refusée 503 runtime_disabled', async () => {
        const paths: Array<[Method, string]> = [
            ['post', '/api/runtime/v1/register'],
            ['get', '/api/runtime/v1/stream'],
            ['put', '/api/runtime/v1/conversations/s1/transcript'],
            ['get', '/api/runtime/v1/e2ee/members/keys'],
            ['get', '/api/runtime/v1/inexistante'],
        ];
        for (const [method, path] of paths) {
            expect({ path, ...(await hit(realUrl, method, path)) }).toEqual({ path, status: 503, body: { error: 'runtime_disabled' } });
        }
    });

    // Depuis l'intégration de L02 et L03, les routeurs ne sont plus vides : chaque route utilisateur
    // prévue doit être prise en charge par le routeur de son lot, et ne jamais retomber sur la
    // sentinelle de fin de chaîne (404 { owner: 'none' }).
    test('les routes utilisateur prévues sont prises en charge par les routeurs des lots', async () => {
        for (const spec of Object.values(USER_SPEC)) {
            for (const [method, path] of spec.routes) {
                const url = concrete(join(spec.prefix, path));
                const res = await hit(realUrl, method, url);
                expect({ url, fellThrough: res.status === 404 && JSON.stringify(res.body) === JSON.stringify({ owner: 'none' }) })
                    .toEqual({ url, fellThrough: false });
            }
        }
    });
});
