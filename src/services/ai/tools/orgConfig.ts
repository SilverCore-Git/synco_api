import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { fail, ok, type ServiceResult } from '../serviceResult.js';
import type { ToolSpec } from '../toolSpec.js';
import type { AiProviderEntry, AiProviderId } from '../orgAiConfig.js';
import { CONFIG_KINDS } from '../../aiRuntime/actionPlanConfig.js';
import { ACTIVE_FEATURES, OPT_IN_FEATURES, type ActiveFeature } from '../../aiRuntime/featurePolicyContract.js';
import type { PolicyReadDb } from '../../aiRuntime/featurePolicy.js';

/**
 * Configuration de l'org par la conversation (synco_ai_runtime/docs/plan/15 §13, PC147 à PC150 ; catalogue L14 G6, I3).
 *
 *   - `read_org_settings` (`server`, R0, tous régimes) : ce que l'utilisateur peut lire, ses droits `canEdit`, JAMAIS
 *     une clé (seulement `hasApiKey`) ; politiques : mode et NOMBRE de membres (jamais la liste, ≥ 1 000 membres).
 *   - `change_org_settings` (`client`, RP, `device_only`) : régimes `server` et `client`, l'appareil exécute après la
 *     confirmation de l'utilisateur (même carte, même section rouge que le plan). En régime `runtime`, l'agent passe par
 *     `propose_actions` et les mêmes `kind` (12 §4.2 bis) ; ce nom sert aussi d'interrupteur : `deny` pour l'org ferme
 *     toute configuration par la conversation.
 */

const SECTIONS = ['general', 'modules', 'ai', 'policies', 'me'] as const;
type Section = (typeof SECTIONS)[number];
const MODULES = ['todo', 'files', 'ai', 'agenda'] as const;

/**
 * Jeton qui ressemble à une clé d'API (mêmes règles que `secretPasteGuard.ts` de l'app et `plan/config.rs`, vecteur
 * `secret-paste-cases.json`) : sert ici à masquer une clé recopiée par erreur dans une adresse (`?key=…`).
 */
const PREFIXES = ['sk-', 'AIza', 'xai-', 'gsk_', 'hf_', 'ghp_', 'gho_', 'github_pat_', 'glpat-', 'xoxb-', 'xoxp-', 'AKIA'];
function entropyBits(token: string): number {
    const counts = new Map<string, number>();
    for (const c of token) counts.set(c, (counts.get(c) ?? 0) + 1);
    let bits = 0;
    for (const n of counts.values()) {
        const p = n / token.length;
        bits -= p * Math.log2(p);
    }
    return bits;
}
export function tokenIsSecret(token: string): boolean {
    if (PREFIXES.some((p) => token.startsWith(p)) && token.length >= 20) return true;
    if (/^[0-9a-f]{32,}$/.test(token)) return true;
    if (token.length < 32) return false;
    return /[A-Z]/.test(token) && /[a-z]/.test(token) && /[0-9]/.test(token) && entropyBits(token) >= 4.0;
}
/** Adresses d'hôtes connus dont les identifiants ne sont pas des clés (Google Docs, Drive). */
const IGNORED_URL = /https?:\/\/(?:docs|drive)\.google\.com(?=[/?#\s]|$)\S*/g;
export const looksLikeSecret = (text: string): boolean => text.replace(IGNORED_URL, ' ').split(/[^A-Za-z0-9_-]+/).some(tokenIsSecret);

/**
 * Adresse réduite au schéma et à l'hôte (relecture m8) : ni identifiants, ni chemin, ni paramètres (une clé y est
 * parfois recopiée). Illisible : `[masqué]`.
 */
export function originOnly(v: string | undefined): string | undefined {
    if (v === undefined) return undefined;
    try {
        const u = new URL(v);
        return u.protocol === 'https:' || u.protocol === 'http:' ? `${u.protocol}//${u.host}` : '[masqué]';
    } catch {
        return '[masqué]';
    }
}
const masked = (v: string | undefined): string | undefined => (v === undefined ? undefined : looksLikeSecret(v) ? '[masqué]' : v);

/** Entrée de fournisseur lisible : champs de la liste blanche seulement, `hasApiKey` recalculé, jamais la clé. */
function providerView(entry: AiProviderEntry, hasApiKey: boolean) {
    return {
        enabled: entry.enabled,
        ...(entry.modelId && { modelId: masked(entry.modelId) }),
        ...(entry.lightModelId && { lightModelId: masked(entry.lightModelId) }),
        ...(entry.strongModelId && { strongModelId: masked(entry.strongModelId) }),
        ...(entry.endpointUrl && { endpointUrl: originOnly(entry.endpointUrl) }),
        ...(entry.gatewayUrl && { gatewayUrl: originOnly(entry.gatewayUrl) }),
        hasApiKey,
    };
}

async function policyCount(orgId: string, feature: ActiveFeature): Promise<{ mode: string; memberCount: number }> {
    const { readEffectivePolicy } = await import('../../aiRuntime/featurePolicy.js');
    const eff = await readEffectivePolicy(prisma as unknown as PolicyReadDb, orgId, feature);
    if (eff.mode === 'none') return { mode: 'none', memberCount: 0 };
    if (eff.mode === 'all') return { mode: 'all', memberCount: await prisma.orgMember.count({ where: { organizationId: orgId } }) };
    const memberCount = eff.source === 'config'
        ? eff.configMemberIds.length
        : await prisma.aiFeaturePolicyMember.count({ where: { orgId, feature } });
    return { mode: 'list', memberCount };
}

export async function readOrgSettings(userId: string, orgId: string, wanted: readonly Section[]): Promise<ServiceResult<Record<string, unknown>>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, 'Forbidden');
    // Imports différés : orgAiConfig → toolPolicyGuard → toolRegistry → ce domaine (cycle au chargement).
    const { getProviderApiKey, isLegacyAiConfig, normalizeAiConfig } = await import('../orgAiConfig.js');
    const { listMine } = await import('../personalProviders.js');
    const { isFeatureAllowed } = await import('../../aiRuntime/featurePolicy.js');
    const org = await prisma.organization.findUnique({
        where: { id: orgId },
        select: { id: true, name: true, ownerId: true, features: true, activeModules: true, aiApiKey: true, aiProviderKeys: true },
    });
    if (!org) return fail(404, 'Organization not found');
    const db = prisma as unknown as PolicyReadDb;
    const now = new Date();
    const has = (p: string) => perm.isOwner || perm.permissions[p as keyof typeof perm.permissions] === true;
    const personal = await isFeatureAllowed(db, orgId, userId, 'personal_ai_providers', now);
    const optIns = Object.fromEntries(await Promise.all(OPT_IN_FEATURES.map(async (f) => [f, await isFeatureAllowed(db, orgId, userId, f, now)] as const)));
    const out: Record<string, unknown> = {
        // Droits de l'utilisateur, pour ne proposer que ce qui passera (même table que le refus au dépôt du plan).
        canEdit: {
            general: has('ORG_GENERAL'),
            modules: has('ORG_GENERAL'),
            ai: has('ORG_GENERAL') && has('ORG_AI'),
            policies: has('ORG_AI'),
            personalProviders: personal.allowed,
            selfOptIn: Object.fromEntries(OPT_IN_FEATURES.map((f) => [f, optIns[f].allowed])),
        },
    };
    const sections = new Set<Section>(wanted.length ? wanted : SECTIONS);
    const active = (org.activeModules ?? {}) as Record<string, unknown>;
    if (sections.has('general')) {
        out.general = { id: org.id, name: org.name, isOwner: org.ownerId === userId, memberCount: await prisma.orgMember.count({ where: { organizationId: orgId } }) };
    }
    if (sections.has('modules')) {
        const features = (org.features as string[]) ?? [];
        out.modules = Object.fromEntries(MODULES.map((m) => [m, { available: features.includes(m), enabled: active[m] === true || (m === 'files' && active[m] !== false && features.includes(m)) }]));
    }
    if (sections.has('ai')) {
        const raw = active.aiConfig;
        const cfg = normalizeAiConfig(raw);
        const stored = { activeModulesAiConfig: raw, aiApiKey: org.aiApiKey, aiProviderKeys: org.aiProviderKeys };
        const providers = Object.fromEntries(Object.entries(cfg.providers).map(([id, e]) => [id, providerView(e as AiProviderEntry, getProviderApiKey(stored, id as AiProviderId) !== undefined)]));
        out.ai = {
            legacyFormat: isLegacyAiConfig(raw),
            defaultProvider: cfg.defaultProvider,
            reasoningEffort: cfg.reasoningEffort,
            providers,
            personalProviders: { allowedKinds: cfg.personalProviders?.allowedKinds ?? null },
            webSearch: cfg.webSearch ? { provider: cfg.webSearch.provider } : null,
            runtime: cfg.runtime
                ? { enabled: cfg.runtime.enabled, maxDelegationDays: cfg.runtime.maxDelegationDays, toolPolicy: cfg.runtime.toolPolicy, limits: cfg.runtime.limits }
                : { enabled: false },
        };
    }
    if (sections.has('policies')) {
        const policies: Record<string, unknown> = {};
        for (const f of ACTIVE_FEATURES) policies[f] = await policyCount(orgId, f);
        out.policies = policies;
    }
    if (sections.has('me')) {
        const mine = personal.allowed || (await prisma.aiPersonalProvider.count({ where: { orgId, userId } })) > 0
            ? await listMine(prisma, orgId, userId)
            : [];
        out.me = {
            optIns: Object.fromEntries(OPT_IN_FEATURES.map((f) => [f, { allowed: optIns[f].allowed, enabled: optIns[f].enabled }])),
            personalProviders: mine.slice(0, 20).map((p) => ({
                id: p.id, kind: p.kind, label: p.label, state: p.state, hasApiKey: p.hasApiKey,
                ...(p.config && { modelId: masked(p.config.modelId), lightModelId: masked(p.config.lightModelId), strongModelId: masked(p.config.strongModelId) }),
            })),
        };
    }
    return ok(out);
}

const toToolResult = (r: ServiceResult<Record<string, unknown>>) => r;

export const orgConfigTools: ToolSpec[] = [
    {
        name: 'read_org_settings',
        domain: 'members',
        thirdPartyText: true,
        untrusted: 'org',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['réglages', 'configuration', 'paramètres', 'modules', 'fournisseur', 'politique', 'accès web', 'mode autonome', 'settings', 'config'],
        core: false,
        runtime: 'yes',
        category: 'server',
        mutating: false,
        description: "Lire les réglages de l'organisation que je peux voir (général, modules, Synco AI, politiques IA, mes activations et fournisseurs personnels) et mes droits `canEdit`. Ne renvoie jamais de clé d'API (seulement `hasApiKey`). À lire avant de proposer un changement de réglage.",
        parameters: z.object({ sections: z.array(z.enum(SECTIONS)).max(SECTIONS.length).optional() }),
        execute: async ({ orgId, userId, args }) => toToolResult(await readOrgSettings(userId, orgId, (args?.sections ?? []) as Section[])),
    },
    {
        name: 'change_org_settings',
        domain: 'members',
        thirdPartyText: false,
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['régler', 'configurer', 'activer', 'désactiver', 'module', 'fournisseur', 'politique', 'clé', 'configure', 'enable'],
        core: false,
        runtime: 'device_only',
        category: 'client',
        mutating: true,
        description: "Proposer des changements de réglages (mêmes `kind` que les actions de configuration d'un plan : org.settings.update, org.modules.update, org.ai.config.update, org.ai.policy.update, org.ai.key.set, org.ai.personal_provider.block, personal_provider.upsert, personal_provider.delete, personal_provider.key.set, ai.self.opt_in). L'utilisateur valide chaque changement ; son appareil l'exécute avec ses propres droits. Aucune clé d'API dans les arguments : `org.ai.key.set` / `personal_provider.key.set` ouvrent une saisie sécurisée.",
        parameters: z.object({
            changes: z.array(z.object({ kind: z.enum(CONFIG_KINDS), args: z.record(z.string(), z.unknown()) }).strict()).min(1).max(20),
        }),
    },
];
