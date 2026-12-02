import { z } from 'zod';
import type { PermissionResult } from '@/utils/getPermission.js';
import { OPT_IN_FEATURES, type OptInFeature } from './featurePolicyContract.js';
import { toManifestEntry, type ToolManifestEntry } from '@/services/ai/toolManifest.js';
import type { RuntimeToolSpec } from '@/services/ai/toolSpec.js';

/**
 * Types d'action de configuration (synco_ai_runtime/docs/plan/12 §4.2 bis, 15 §13, PC147 à PC150), côté API.
 *
 * L'API ne lit jamais le clair d'un plan : le worker joint à chaque action de configuration une métadonnée en clair
 * (`plan.actions[i].config` = `{ kind, feature?, enabled? }`) pour que l'API refuse AU DÉPÔT une action que le
 * propriétaire ne pourrait pas faire à l'écran (`403 permission_required`, avec `n`). C'est une protection de plus,
 * pas la seule : l'appareil recontrôle la permission à l'affichage et la route qu'il appelle à l'exécution fait foi
 * (un worker qui omettrait la métadonnée ne gagne donc rien). Table figée par le vecteur `org-config-kinds.json`
 * (`permissions`, `permissionCases`).
 */

export const CONFIG_KINDS = [
    'org.settings.update',
    'org.modules.update',
    'org.ai.config.update',
    'org.ai.policy.update',
    'org.ai.key.set',
    'org.ai.personal_provider.block',
    'personal_provider.upsert',
    'personal_provider.delete',
    'personal_provider.key.set',
    'ai.self.opt_in',
] as const;
export type ConfigKind = (typeof CONFIG_KINDS)[number];

/** Métadonnée en clair d'une action de configuration (`ai.self.opt_in` : fonctionnalité et sens obligatoires). */
export const configMetaSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('ai.self.opt_in'), feature: z.enum(OPT_IN_FEATURES), enabled: z.boolean() }).strict(),
    z.object({ kind: z.enum(CONFIG_KINDS.filter((k) => k !== 'ai.self.opt_in') as [Exclude<ConfigKind, 'ai.self.opt_in'>, ...Exclude<ConfigKind, 'ai.self.opt_in'>[]]) }).strict(),
]);
export type ConfigMeta = z.infer<typeof configMetaSchema>;

type OrgPermission = 'ORG_GENERAL' | 'ORG_AI';

/** Ce qu'exige un kind : des permissions d'org (le propriétaire les a toutes), ou une politique d'org IA. */
export type ConfigRequirement = { permissions: readonly OrgPermission[] } | { policy: 'personal_ai_providers' | OptInFeature } | { none: true };

/**
 * Exigence de la ROUTE que l'appareil appellera (elle fait foi) :
 *   - `PATCH /api/orgs/:orgId` (modules, `aiConfig`, clés de l'org) exige `ORG_GENERAL`, et `ORG_AI` en plus pour
 *     `aiConfig` (orgService.updateOrganization) ;
 *   - routes de politique et blocage d'un fournisseur personnel : propriétaire ou `ORG_AI` ;
 *   - fournisseurs personnels : politique `personal_ai_providers` (création, modification, clé), suppression permise ;
 *   - activation personnelle : politique de la fonctionnalité (`PUT …/me/:feature/opt-in`), désactivation permise.
 */
export function configRequirement(meta: ConfigMeta): ConfigRequirement {
    switch (meta.kind) {
        case 'org.settings.update':
        case 'org.modules.update':
            return { permissions: ['ORG_GENERAL'] };
        case 'org.ai.config.update':
        case 'org.ai.key.set':
            return { permissions: ['ORG_GENERAL', 'ORG_AI'] };
        case 'org.ai.policy.update':
        case 'org.ai.personal_provider.block':
            return { permissions: ['ORG_AI'] };
        case 'personal_provider.upsert':
        case 'personal_provider.key.set':
            return { policy: 'personal_ai_providers' };
        case 'personal_provider.delete':
            return { none: true };
        case 'ai.self.opt_in':
            return meta.enabled ? { policy: meta.feature } : { none: true };
    }
}

export type PolicyCheck = (feature: 'personal_ai_providers' | OptInFeature) => Promise<boolean>;

/** La personne peut-elle faire elle-même ce que l'action demande ? */
export async function configAllowed(meta: ConfigMeta, perm: Pick<PermissionResult, 'isOwner' | 'permissions'> | null, policyAllowed: PolicyCheck): Promise<boolean> {
    if (!perm) return false;
    const req = configRequirement(meta);
    if ('none' in req) return true;
    if ('policy' in req) return policyAllowed(req.policy);
    return perm.isOwner || req.permissions.every((p) => perm.permissions[p] === true);
}

/**
 * Première action de configuration refusée (dans l'ordre de `n`), ou `null`. Les politiques ne sont lues qu'une fois
 * chacune.
 */
export async function firstForbiddenConfigAction(
    actions: ReadonlyArray<{ n: number; config?: ConfigMeta }>,
    perm: Pick<PermissionResult, 'isOwner' | 'permissions'> | null,
    policyAllowed: PolicyCheck,
): Promise<number | null> {
    const cache = new Map<string, Promise<boolean>>();
    const cached: PolicyCheck = (feature) => {
        let p = cache.get(feature);
        if (!p) {
            p = policyAllowed(feature);
            cache.set(feature, p);
        }
        return p;
    };
    for (const a of [...actions].sort((x, y) => x.n - y.n)) {
        if (a.config && !(await configAllowed(a.config, perm, cached))) return a.n;
    }
    return null;
}

/** Outil auquel les kinds de configuration sont liés (`config::CONFIG_TOOL` de synco-e2ee). */
export const CONFIG_TOOL = 'change_org_settings';

/**
 * Manifeste servi au runtime : `change_org_settings` est `device_only` (jamais montré au modèle ni exécuté par le
 * worker, qui le lit comme non exécutable), mais il y figure pour que le worker sache si les kinds de configuration
 * sont proposables (outil absent ou `deny` → kind refusé, même règle que l'app). La version reste celle du manifeste
 * complet.
 */
export function withConfigTool<M extends { version: string; tools: ToolManifestEntry[] }>(manifest: M, tools: readonly RuntimeToolSpec[]): M {
    const spec = tools.find((t) => t.name === CONFIG_TOOL);
    if (!spec || manifest.tools.some((t) => t.name === CONFIG_TOOL)) return manifest;
    return { ...manifest, tools: [...manifest.tools, toManifestEntry(spec)] };
}
