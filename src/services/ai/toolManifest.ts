import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isExcludedTool, isSensitiveRisk, TOOL_DOMAINS, type RuntimeToolSpec, type ToolDomain } from './toolSpec.js';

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
    defaultPolicy: NonNullable<RuntimeToolSpec['defaultPolicy']> | null;
    keywords: string[];
    core: boolean;
    runtime: NonNullable<RuntimeToolSpec['runtime']>;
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
        defaultPolicy: spec.defaultPolicy ?? null,
        keywords: spec.keywords ?? [],
        core: spec.core ?? false,
        runtime: spec.runtime ?? 'yes',
        parameters: z.toJSONSchema(spec.parameters),
    };
}

/** Manifeste complet (outils exclus retirés), ordre du registre. */
export function buildToolManifest(tools: readonly RuntimeToolSpec[]): ToolManifestEntry[] {
    return tools.filter((t) => !isExcludedTool(t.name)).map(toManifestEntry);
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
}

export interface VersionedManifest {
    /** Version du manifeste COMPLET, quel que soit le filtre : un client léger compare la même valeur. */
    version: string;
    tools: ToolManifestEntry[];
}

export function buildVersionedManifest(tools: readonly RuntimeToolSpec[], filter: ManifestFilter = {}): VersionedManifest {
    const all = buildToolManifest(tools);
    const selected = all.filter((e) => (filter.domain === undefined || e.domain === filter.domain) && (!filter.core || e.core));
    return { version: manifestVersion(all), tools: selected };
}

export const isToolDomain = (v: unknown): v is ToolDomain => typeof v === 'string' && (TOOL_DOMAINS as readonly string[]).includes(v);
