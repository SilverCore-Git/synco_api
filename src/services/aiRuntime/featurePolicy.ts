import type { Db, FeatureDecision } from './conversationDeps.js';
import {
    AUTONOMY_WARNING_VERSION,
    FEATURE_LIST_MAX_MEMBERS,
    WEB_ACCESS_WARNING_VERSION,
    type PolicyFeature,
    type PolicyMode,
} from './featurePolicyContract.js';
import { readOrgRuntimePolicy } from './runtimePolicy.js';
import type { OrgRuntimePolicy } from './runtimePolicyContract.js';

/**
 * Lecture des politiques d'org des fonctionnalités IA (synco_ai_runtime/docs/plan/12 §11.1, §11.2, §11.5).
 *
 * `isFeatureAllowed` est la fonction unique côté serveur : { allowed, enabled } ; « autorisé et activé » = les
 * deux. Le runtime ne lit aucune politique, l'app masque ou grise, seul le serveur fait foi.
 *
 *   - `autonomous_mode` : défaut `none` (PC39, administrateurs compris) ; activé = `AiFeatureOptIn` à la
 *     `warningVersion` courante ;
 *   - `runtime_mode` : sans ligne `AiFeaturePolicy`, lu de `aiConfig.runtime.members` / `memberIds` (§11.5,
 *     lecture tolérante de `readOrgRuntimePolicy`, illisible → liste vide) ; activé = délégation active ;
 *   - `tool_auto_accept` : défaut `all` ; le réglage est local à l'app (jamais pour une action sensible, §4),
 *     le serveur ne le connaît pas : « activé » suit « autorisé » ;
 *   - `web_access` (L00i, PC92) : défaut `none`, administrateurs compris ; activé = `AiFeatureOptIn` à la
 *     `warningVersion` courante de l'accès web ;
 *   - `subagents`, `agent_memory`, `personal_ai_providers` (L17, PC146) : défaut `none`, sans opt-in : « activé » suit « autorisé » ;
 *   - `call_transcription` (L19a) : défaut `all` (le chiffrement de bout en bout est préservé et chacun donne son accord
 *     par appel), sans opt-in : « activé » suit « autorisé » ;
 *   - `voice_note_transcription` (messages vocaux) : défaut `all` (Whisper sur l'appareil du destinataire, rien n'est
 *     envoyé), sans opt-in : « activé » suit « autorisé » ;
 *   - `cloud_transcription` : défaut `none` (PC146 : l'audio part chez un fournisseur cloud), sans opt-in : « activé »
 *     suit « autorisé » ; l'accord de chacun, par appel, reste demandé par l'appareil ;
 *   - fonctionnalités réservées (PC42) : jamais autorisées ni activées.
 */

/** Ce que la lecture d'une politique demande à la base (le client Prisma, ou une transaction). */
export type PolicyReadDb = Pick<
    Db,
    'aiFeaturePolicy' | 'aiFeaturePolicyMember' | 'aiFeatureOptIn' | 'aiRuntimeDelegation' | 'organization'
>;

export interface EffectivePolicy {
    mode: PolicyMode;
    /** `row` : ligne en base ; `config` : repli sur `aiConfig.runtime` (runtime_mode) ; `default` : défaut du §11.1. */
    source: 'row' | 'config' | 'default';
    updatedAt: Date | null;
    updatedBy: string | null;
    /** Membres du repli `config` quand `mode = list` (jamais plus de 1 000). */
    configMemberIds: readonly string[];
}

/** Liste du repli `aiConfig.runtime` bornée comme une liste en base (PC30) : toutes les lectures du repli passent par ici. */
export const boundedConfigMembers = (allowed: readonly string[]): readonly string[] => allowed.slice(0, FEATURE_LIST_MAX_MEMBERS);

const DEFAULT_MODE: Record<PolicyFeature, PolicyMode> = {
    autonomous_mode: 'none',
    runtime_mode: 'none',
    tool_auto_accept: 'all',
    web_access: 'none',
    subagents: 'none',
    agent_memory: 'none',
    personal_ai_providers: 'none',
    call_transcription: 'all', // ouverte par défaut : transcription locale, chiffrée de bout en bout, accord de chacun
    voice_note_transcription: 'all', // ouverte par défaut : le destinataire transcrit sur son appareil, rien ne sort
    cloud_transcription: 'none', // fermée par défaut : l'audio part chez un fournisseur cloud
    runtime_transcription: 'none',
    rich_push: 'none',
};

export async function readOrgAiConfig(db: Pick<Db, 'organization'>, orgId: string): Promise<unknown> {
    const org = await db.organization.findUnique({ where: { id: orgId }, select: { activeModules: true } });
    const modules = org?.activeModules;
    return modules && typeof modules === 'object' && !Array.isArray(modules) ? (modules as Record<string, unknown>).aiConfig : undefined;
}

/** Politique en vigueur : la ligne si elle existe, sinon le défaut (ou, pour `runtime_mode`, `aiConfig.runtime`). */
export async function readEffectivePolicy(
    db: PolicyReadDb,
    orgId: string,
    feature: PolicyFeature,
    aiConfig?: unknown,
): Promise<EffectivePolicy> {
    const row = await db.aiFeaturePolicy.findFirst({
        where: { orgId, feature },
        select: { mode: true, updatedAt: true, updatedBy: true },
    });
    if (row) {
        const mode: PolicyMode = row.mode === 'all' ? 'all' : row.mode === 'list' ? 'list' : 'none'; // valeur inconnue : refus
        return { mode, source: 'row', updatedAt: row.updatedAt, updatedBy: row.updatedBy, configMemberIds: [] };
    }
    if (feature === 'runtime_mode') {
        const policy = readOrgRuntimePolicy(aiConfig === undefined ? await readOrgAiConfig(db, orgId) : aiConfig);
        const members = policy.allowedMembers;
        return {
            mode: members === 'all' ? 'all' : 'list',
            source: 'config',
            updatedAt: null,
            updatedBy: null,
            configMemberIds: members === 'all' ? [] : boundedConfigMembers(members),
        };
    }
    return { mode: DEFAULT_MODE[feature], source: 'default', updatedAt: null, updatedBy: null, configMemberIds: [] };
}

/** L'utilisateur figure-t-il dans la politique ? (`list` : une ligne `AiFeaturePolicyMember`, ou le repli.) */
export async function isMemberAllowed(db: PolicyReadDb, orgId: string, userId: string, feature: PolicyFeature, eff: EffectivePolicy): Promise<boolean> {
    if (eff.mode === 'all') return true;
    if (eff.mode === 'none') return false;
    if (eff.source === 'config') return eff.configMemberIds.includes(userId);
    const hit = await db.aiFeaturePolicyMember.findFirst({ where: { orgId, feature, userId }, select: { userId: true } });
    return !!hit;
}

/**
 * Mode runtime : même règle que l'ancien `isRuntimeAllowedForUser` (mode coupé = refus) avec la liste des membres
 * lue de la politique `runtime_mode` (ligne, sinon `aiConfig.runtime`).
 */
export async function isRuntimeModeAllowed(db: PolicyReadDb, orgId: string, userId: string, policy: OrgRuntimePolicy): Promise<boolean> {
    if (!policy.enabled) return false;
    const row = await db.aiFeaturePolicy.findFirst({ where: { orgId, feature: 'runtime_mode' }, select: { mode: true } });
    if (!row) return policy.allowedMembers === 'all' || boundedConfigMembers(policy.allowedMembers).includes(userId);
    if (row.mode === 'all') return true;
    if (row.mode !== 'list') return false;
    return !!(await db.aiFeaturePolicyMember.findFirst({ where: { orgId, feature: 'runtime_mode', userId }, select: { userId: true } }));
}

/** `isFeatureAllowed(orgId, userId, feature)` (12 §11.2). */
export async function isFeatureAllowed(
    db: PolicyReadDb,
    orgId: string,
    userId: string,
    feature: PolicyFeature,
    now: Date = new Date(),
): Promise<FeatureDecision> {
    switch (feature) {
        case 'autonomous_mode': {
            const eff = await readEffectivePolicy(db, orgId, feature);
            const allowed = await isMemberAllowed(db, orgId, userId, feature, eff);
            const optIn = await db.aiFeatureOptIn.findFirst({ where: { orgId, userId, feature }, select: { warningVersion: true } });
            return { allowed, enabled: !!optIn && optIn.warningVersion === AUTONOMY_WARNING_VERSION };
        }
        case 'runtime_mode': {
            const aiConfig = await readOrgAiConfig(db, orgId);
            const policy = readOrgRuntimePolicy(aiConfig);
            const allowed = await isRuntimeModeAllowed(db, orgId, userId, policy);
            const active = await db.aiRuntimeDelegation.findFirst({
                where: { orgId, userId, status: 'active', expiresAt: { gt: now } },
                select: { id: true },
            });
            return { allowed, enabled: !!active };
        }
        case 'tool_auto_accept': {
            const eff = await readEffectivePolicy(db, orgId, feature);
            const allowed = await isMemberAllowed(db, orgId, userId, feature, eff);
            return { allowed, enabled: allowed };
        }
        case 'web_access': {
            const eff = await readEffectivePolicy(db, orgId, feature);
            const allowed = await isMemberAllowed(db, orgId, userId, feature, eff);
            const optIn = await db.aiFeatureOptIn.findFirst({ where: { orgId, userId, feature }, select: { warningVersion: true } });
            return { allowed, enabled: allowed && !!optIn && optIn.warningVersion === WEB_ACCESS_WARNING_VERSION };
        }
        case 'subagents':
        case 'agent_memory':
        case 'personal_ai_providers':
        case 'call_transcription':
        case 'voice_note_transcription':
        case 'cloud_transcription': {
            // PC146 : fermées par défaut (sauf call_transcription, ouverte) ; sans opt-in séparé (l'acte du membre est sa propre activation), « activé »
            // suit « autorisé ». Chaque usage relit cette décision (15 §12.2).
            const eff = await readEffectivePolicy(db, orgId, feature);
            const allowed = await isMemberAllowed(db, orgId, userId, feature, eff);
            return { allowed, enabled: allowed };
        }
        default:
            return { allowed: false, enabled: false };
    }
}

/** Contrôle « mode runtime autorisé pour cet utilisateur » injectable (second verrou, routes de L02). */
export type RuntimeModeCheck = (orgId: string, userId: string, aiConfig: unknown) => Promise<boolean>;

/** Version branchée sur la base : `aiConfig` est l'état IA de l'org déjà lu par l'appelant (repli du §11.5). */
export const prismaRuntimeModeCheck: RuntimeModeCheck = async (orgId, userId, aiConfig) => {
    const { prisma } = await import('@/lib/prisma.js');
    return isRuntimeModeAllowed(prisma, orgId, userId, readOrgRuntimePolicy(aiConfig));
};

/** « Autorisé et activé » du mode autonome, branché sur la base (second verrou, 12 §10.4). */
export const prismaAutonomyCheck = async (orgId: string, userId: string): Promise<boolean> => {
    const { prisma } = await import('@/lib/prisma.js');
    const decision = await isFeatureAllowed(prisma, orgId, userId, 'autonomous_mode');
    return decision.allowed && decision.enabled;
};
