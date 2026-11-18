import { DISABLED_ORG_RUNTIME_POLICY, type OrgRuntimePolicy } from './runtimePolicyContract.js';

/**
 * Lecture de la politique runtime de l'org (07 §6).
 *
 * PROPRIÉTÉ : L02 remplit l'implémentation (lecture tolérante de `aiConfig.runtime`, défauts de 09,
 * bornes D4, conservation de la sous-clé par `normalizeAiConfig`). La SIGNATURE est gelée : L03
 * l'appelle pour le dépôt de délégation et la bascule.
 *
 * État socle : fermé par défaut, toute org est vue sans mode runtime.
 */
export * from './runtimePolicyContract.js';

/** `aiConfig` = `Organization.activeModules.aiConfig` tel que stocké (format quelconque, y compris v1). */
export function readOrgRuntimePolicy(_aiConfig: unknown): OrgRuntimePolicy {
    return DISABLED_ORG_RUNTIME_POLICY;
}
