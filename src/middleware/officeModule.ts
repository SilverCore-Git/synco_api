/**
 * Module « Office » (bêta) : ouverture, modification et co-édition des documents Word, Excel et PowerPoint dans la
 * visionneuse de fichiers (spec : synco_app/vibe/features/OFFICE_EDITOR_FEATURE.md).
 *
 * Comme Tableau blanc, Tâches et Agenda : disponible si l'administrateur l'a mis dans `features`, actif si
 * l'organisation l'a allumé dans `activeModules`. Il dépend en plus du module Fichiers : les documents qu'il ouvre
 * sont ceux des espaces. Éteint, les documents Office restent de simples fichiers à télécharger ; rien n'est supprimé.
 *
 * Pendant la bêta, le module est disponible mais éteint par défaut : l'organisation choisit de l'essayer.
 */

export const OFFICE_MODULE = 'office';

type OrgModulesInput = { features?: unknown; activeModules?: unknown } | null | undefined;

/** `activeModules` peut être un objet ou, ancien format, une chaîne JSON. Toute autre valeur vaut `{}`. */
export function readActiveModules(raw: unknown): Record<string, unknown> {
    let modules: unknown = raw;
    if (typeof modules === 'string') {
        try { modules = JSON.parse(modules); } catch { modules = null; }
    }
    return modules && typeof modules === 'object' && !Array.isArray(modules) ? (modules as Record<string, unknown>) : {};
}

function readFeatures(raw: unknown): string[] {
    return Array.isArray(raw) ? raw.filter((f): f is string => typeof f === 'string') : [];
}

/** Le module Fichiers est disponible et n'a pas été éteint (il est allumé par défaut : seul `false` l'éteint). */
function isFilesModuleOn(features: string[], modules: Record<string, unknown>): boolean {
    return features.includes('files') && modules.files !== false;
}

/** Le module Office est actif : disponible, allumé explicitement, et le module Fichiers est actif. */
export function isOfficeModuleOn(org: OrgModulesInput): boolean {
    if (!org) return false;
    const features = readFeatures(org.features);
    if (!features.includes(OFFICE_MODULE)) return false;
    const modules = readActiveModules(org.activeModules);
    return modules[OFFICE_MODULE] === true && isFilesModuleOn(features, modules);
}

/**
 * Valeur d'`activeModules.office` à enregistrer : `false` si le module n'est pas disponible ou si le module Fichiers
 * ne l'est pas. Sinon la valeur demandée, ramenée à un booléen (absente = éteint).
 */
export function clampOfficeModule(features: unknown, modules: Record<string, unknown>): boolean {
    const list = readFeatures(features);
    if (!list.includes(OFFICE_MODULE) || !isFilesModuleOn(list, modules)) return false;
    return modules[OFFICE_MODULE] === true;
}
