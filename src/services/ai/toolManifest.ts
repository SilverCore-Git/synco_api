import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isExcludedTool, isHiddenFromRuntime, isSensitiveRisk, TOOL_DOMAINS, type RuntimeToolSpec, type ToolDomain } from './toolSpec.js';

/**
 * Manifeste des outils (L14 §6.3) : source unique de `GET /api/orgs/:orgId/ai/tools`, du manifeste donné
 * au runtime et de `find_tools`. Un outil exclu (EX-1 à EX-18, PC87) n'y figure jamais.
 */
export interface ToolManifestEntry {
    name: string;
    description: string;
    category: RuntimeToolSpec['category'];
    mutating: boolean;
    interactive: boolean;
    domain: ToolDomain | null;
    risk: NonNullable<RuntimeToolSpec['risk']> | null;
    /** R3, R4, RP : non précoché, jamais `auto`. Recalculé ici, jamais lu d'un nom d'outil. */
    sensitive: boolean;
    /** Exception explicite (web_search, web_fetch) : sensible mais `auto`, garde ailleurs (12 §4.1 règle 4). */
    sensitiveAutoAllowed: boolean;
    /** Étiquette `source` de l'enveloppe `<untrusted>` à poser autour du résultat, ou null. */
    untrusted: string | null;
    thirdPartyText: boolean;
    defaultPolicy: NonNullable<RuntimeToolSpec['defaultPolicy']> | null;
    keywords: string[];
    core: boolean;
    runtime: NonNullable<RuntimeToolSpec['runtime']>;
    /** Peut modifier l'org par ce qu'il lance (`spawn_subagent`, 15 §2.2) : présent et vrai seulement dans ce cas. */
    mayMutate?: true;
    parameters: unknown;
}

export function toManifestEntry(spec: RuntimeToolSpec): ToolManifestEntry {
    return {
        name: spec.name,
        description: spec.description,
        category: spec.category,
        mutating: spec.mutating,
        interactive: !!spec.interactive,
        domain: spec.domain ?? null,
        risk: spec.risk ?? null,
        sensitive: spec.risk !== undefined ? isSensitiveRisk(spec.risk) : false,
        sensitiveAutoAllowed: spec.sensitiveAutoAllowed === true,
        untrusted: spec.untrusted ?? null,
        thirdPartyText: spec.thirdPartyText === true,
        defaultPolicy: spec.defaultPolicy ?? null,
        keywords: spec.keywords ?? [],
        core: spec.core ?? false,
        runtime: spec.runtime ?? 'yes',
        ...(spec.mayMutate === true ? { mayMutate: true as const } : {}),
        parameters: z.toJSONSchema(spec.parameters),
    };
}

/** Manifeste complet (outils exclus retirés), ordre du registre. */
export function buildToolManifest(tools: readonly RuntimeToolSpec[], excluded?: readonly string[]): ToolManifestEntry[] {
    return tools.filter((t) => !isExcludedTool(t.name, excluded)).map(toManifestEntry);
}

function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([k, v]) => [k, canonical(v)]),
        );
    }
    return value;
}

/** Condensat SHA-256 (hex) du manifeste canonique : clés triées, ordre des outils trié par nom. */
export function manifestVersion(entries: readonly ToolManifestEntry[]): string {
    const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return createHash('sha256').update(JSON.stringify(canonical(sorted))).digest('hex');
}

export interface ManifestFilter {
    domain?: ToolDomain;
    core?: boolean;
    /** Manifeste du runtime : sans les outils `device_only` (EX-13, `create_file`, documentation…). */
    forRuntime?: boolean;
    /**
     * Hors runtime : outils web offerts par le chemin de l'API (`web_access` autorisé et activé, org sans runtime
     * actif, service configuré : `apiWebToolsFor`). Absent : aucun outil web.
     */
    webTools?: readonly string[];
}

export interface VersionedManifest {
    /** Version du manifeste COMPLET, quel que soit le filtre : un client léger compare la même valeur. */
    version: string;
    tools: ToolManifestEntry[];
}

/**
 * Outils propres au runtime par défaut (domaine `web`, L15-web) : hors runtime, ils ne sont offerts que par le
 * chemin de l'API (`ManifestFilter.webTools`, routes `/ai/web/*`), à qui y a droit. Aussi tout outil déclaré
 * `regimes: ['runtime']` (`spawn_subagent` : pas de sous-agents en local ni en régime `server` en v1, PC133).
 */
export const isRuntimeOnlyTool = (spec: { domain?: string; regimes?: readonly string[] }): boolean =>
    spec.domain === 'web' || (spec.regimes !== undefined && spec.regimes.every((r) => r === 'runtime'));

/** Hors runtime : jamais un outil propre au runtime, sauf un outil web que le chemin de l'API offre. */
export const offeredOffRuntime = (spec: { name: string; domain?: string; regimes?: readonly string[] }, webTools: readonly string[] = []): boolean =>
    !isRuntimeOnlyTool(spec) || (spec.domain === 'web' && webTools.includes(spec.name));

export function buildVersionedManifest(tools: readonly RuntimeToolSpec[], filter: ManifestFilter = {}): VersionedManifest {
    const all = buildToolManifest(filter.forRuntime ? tools.filter((t) => !isHiddenFromRuntime(t)) : tools.filter((t) => offeredOffRuntime(t, filter.webTools)));
    const selected = all.filter((e) => (filter.domain === undefined || e.domain === filter.domain) && (!filter.core || e.core));
    return { version: manifestVersion(all), tools: selected };
}

export const isToolDomain = (v: unknown): v is ToolDomain => typeof v === 'string' && (TOOL_DOMAINS as readonly string[]).includes(v);
