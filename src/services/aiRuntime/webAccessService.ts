import type { ServiceCtx } from './conversationResult.js';
import type { WebSearchService } from '@/services/ai/web/webSearchConfig.js';
import { webSearchServiceFor } from '@/services/ai/web/webSearchResolver.js';

/**
 * Accès web de l'agent côté API (synco_ai_runtime/docs/plan/10 §4.2, §4.4 ; 12 §11 ; 04 §4.1, §4.2 ; L15-web).
 *
 * - `webAllowedFor` : `features.webAllowed` du bail et filtre du manifeste servi au runtime = `isFeatureAllowed(web_access)`
 *   autorisé ET activé pour l'utilisateur de l'autorisation (12 §11.2).
 * - `memberNamesForGuard` : noms affichés des membres de l'org (`GET …/web-guard/names`), pour la garde de fuite du
 *   worker. Aucun identifiant ni e-mail ; 10 000 au plus (09 §4.2).
 * - Service de recherche déclaré par le runtime (`PUT /web-provider`) : gardé en mémoire de l'API, par runtime. Le
 *   runtime le redéclare à chaque (re)connexion de son flux (après chaque enregistrement), donc après un
 *   redémarrage de l'API ; rien n'est écrit en base (aucune donnée nouvelle, aucune migration).
 */

/** Services de recherche connus (10 §4.2). */
export const WEB_PROVIDERS = ['staan', 'mojeek', 'searxng', 'brave', 'linkup'] as const;
export type WebProvider = (typeof WEB_PROVIDERS)[number];
export const isWebProvider = (v: unknown): v is WebProvider => typeof v === 'string' && (WEB_PROVIDERS as readonly string[]).includes(v);

/** Noms rendus au plus. */
export const GUARD_NAMES_MAX = 10_000;
/** Outils web : absents du manifeste du runtime sans `webAllowed`. */
export const WEB_TOOL_NAMES: readonly string[] = ['web_search', 'web_fetch'];

const declared = new Map<string, WebProvider | null>();

/** `PUT /web-provider` : service déclaré par le runtime (ou `null`). */
export function declareWebProvider(runtimeId: string, provider: WebProvider | null): void {
    declared.set(runtimeId, provider);
}

/** Service déclaré par un runtime ; `null` si aucun ou pas encore déclaré. */
export function declaredWebProvider(runtimeId: string): WebProvider | null {
    return declared.get(runtimeId) ?? null;
}

/** Tests seulement. */
export function resetDeclaredWebProviders(): void {
    declared.clear();
}

/**
 * Chemin de la recherche web de l'org :
 *
 * - `runtime` : l'org a un runtime ACTIF. La recherche ne passe QUE par lui (proxy `web` du superviseur, service
 *   déclaré par `PUT /web-provider`, `null` tant qu'il n'en a pas déclaré) ; l'API refuse son propre chemin, une
 *   org qui héberge son runtime ne voit pas ses recherches partir par Synco ;
 * - `api` : pas de runtime actif, l'org a relié son service de recherche (paramètres Synco AI, sa clé) : la recherche passe par
 *   `POST /api/orgs/:orgId/ai/web/search` et `…/web/fetch`, appelés par l'appareil ;
 * - `null` : aucun chemin.
 */
export type WebRoute = { via: 'runtime'; provider: WebProvider | null } | { via: 'api'; provider: WebProvider; fetchEnabled: boolean };

export async function orgWebRoute(ctx: ServiceCtx, orgId: string, service?: WebSearchService | null): Promise<WebRoute | null> {
    const rt = await ctx.db.aiRuntime.findFirst({ where: { activeOrgId: orgId, status: 'active' }, select: { id: true } });
    if (rt) return { via: 'runtime', provider: declaredWebProvider(rt.id) };
    const api = service === undefined ? await webSearchServiceFor(ctx, orgId) : service;
    return api ? { via: 'api', provider: api.provider, fetchEnabled: api.fetchEnabled } : null;
}

/** Service de recherche de l'org, quel que soit le chemin (page « Mes données », avertissement de `web_access`). */
export async function orgWebProvider(ctx: ServiceCtx, orgId: string): Promise<WebProvider | null> {
    return (await orgWebRoute(ctx, orgId))?.provider ?? null;
}

/** `isFeatureAllowed(web_access)` autorisé ET activé (12 §11.2). */
export async function webAllowedFor(ctx: ServiceCtx, orgId: string, userId: string): Promise<boolean> {
    const d = await ctx.deps.isFeatureAllowed(orgId, userId, 'web_access');
    return d.allowed && d.enabled;
}

/**
 * Noms affichés des membres de l'org (nom et pseudo), dédoublonnés, 10 000 au plus, par ordre stable. Données lisibles
 * par le serveur (colonnes chiffrées au repos, déchiffrées par le client Prisma), jamais de contenu E2EE.
 */
export async function memberNamesForGuard(ctx: ServiceCtx, orgId: string): Promise<string[]> {
    const members = await ctx.db.orgMember.findMany({
        where: { organizationId: orgId },
        orderBy: { userId: 'asc' },
        take: GUARD_NAMES_MAX,
        select: { userId: true },
    });
    const ids = members.map((m) => m.userId);
    const byId = new Map<string, { name: string; pseudo: string | null }>();
    for (let i = 0; i < ids.length; i += 1000) {
        const users = await ctx.db.user.findMany({ where: { id: { in: ids.slice(i, i + 1000) } }, select: { id: true, name: true, pseudo: true } });
        for (const u of users) byId.set(u.id, { name: u.name, pseudo: u.pseudo });
    }
    const out = new Set<string>();
    for (const id of ids) {
        const u = byId.get(id);
        for (const n of [u?.name, u?.pseudo]) {
            const clean = typeof n === 'string' ? n.trim().slice(0, 200) : '';
            if (clean && out.size < GUARD_NAMES_MAX) out.add(clean);
        }
    }
    return [...out];
}
