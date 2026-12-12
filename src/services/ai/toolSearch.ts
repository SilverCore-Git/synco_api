import { toolRegistry } from './toolRegistry.js';
import { buildToolManifest, offeredOffRuntime, type ToolManifestEntry } from './toolManifest.js';
import { isHiddenFromRuntime, type RuntimeToolSpec, type ToolDomain } from './toolSpec.js';

/** `find_tools` rend au plus 20 outils (L14 §6.2). */
export const FIND_TOOLS_MAX = 20;

const normalize = (s: string): string =>
    s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const words = (s: string): string[] => normalize(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 2);

export interface FoundTool extends ToolManifestEntry {
    /** Présent pour un outil qui passe par le plan d'action : l'agent ne l'appelle pas directement. */
    note?: string;
}

/**
 * Cherche dans le manifeste COMPLET (jamais dans l'ensemble déjà chargé), par correspondance de mots sur le
 * nom, la description et les mots-clés déclarés : aucune IA. Nom d'outil exact : score maximal. Un outil `ask`
 * est rendu avec sa mention « à proposer par propose_actions ».
 */
export function findTools(
    input: { query?: string; domain?: ToolDomain; limit?: number },
    tools: readonly RuntimeToolSpec[] = toolRegistry,
    scope: { denied?: ReadonlySet<string>; runtime?: boolean; excluded?: readonly string[]; webTools?: readonly string[] } = {},
): { tools: FoundTool[]; note?: string } {
    const limit = Math.max(1, Math.min(FIND_TOOLS_MAX, Math.trunc(input.limit ?? FIND_TOOLS_MAX)));
    // Un outil que l'org refuse (`deny`) ou que le runtime ne peut pas exécuter (`device_only`) n'est pas proposé.
    // Hors runtime, jamais d'outil propre au runtime, sauf les outils web du chemin de l'API (`webTools`).
    const visible = tools.filter((t) => !scope.denied?.has(t.name) && !(scope.runtime && isHiddenFromRuntime(t)) && !(!scope.runtime && !offeredOffRuntime(t, scope.webTools)));
    const all = buildToolManifest(visible, scope.excluded);
    const q = words(input.query ?? '');
    // Domaine = filtre. Mais une recherche par mots qui ne trouve rien dans le domaine demandé (le modèle devine mal :
    // les webhooks sont dans `reports`, pas `support`) cherche partout plutôt que de conclure « pas d'outil ».
    const inDomain = all.filter((e) => input.domain === undefined || e.domain === input.domain);
    const matchesSomewhere = (list: ToolManifestEntry[]) => list.some((e) => q.some((w) => {
        const hay = `${normalize(e.name.replace(/_/g, ' '))} ${e.keywords.map(normalize).join(' ')} ${normalize(e.description)}`;
        return hay.includes(w);
    }));
    const widened = input.domain !== undefined && q.length > 0 && !matchesSomewhere(inDomain) && matchesSomewhere(all);
    const entries = widened ? all : inDomain;
    let ranked: ToolManifestEntry[];
    if (q.length === 0) {
        ranked = entries;
    } else {
        const scored: Array<{ e: ToolManifestEntry; score: number }> = [];
        for (const e of entries) {
            const nameWords = new Set(words(e.name.replace(/_/g, ' ')));
            const kw = new Set(e.keywords.flatMap(words));
            const desc = new Set(words(e.description));
            let score = 0;
            for (const w of q) {
                if (normalize(e.name) === w) score += 20;
                if (nameWords.has(w)) score += 5;
                if (kw.has(w)) score += 3;
                if (desc.has(w)) score += 1;
            }
            if (score > 0) scored.push({ e, score });
        }
        scored.sort((a, b) => b.score - a.score || (a.e.name < b.e.name ? -1 : 1));
        ranked = scored.map((s) => s.e);
    }
    return {
        ...(widened ? { note: `Aucun outil ne correspond dans le domaine « ${input.domain} » : résultats de tous les domaines.` } : {}),
        tools: ranked.slice(0, limit).map((e) => {
            // `propose_actions` n'existe que sur le runtime : ailleurs, l'outil s'appelle et la confirmation suit.
            const viaPlan = scope.runtime === true && e.mutating && !e.interactive && (e.defaultPolicy !== 'auto' || (e.sensitive && !e.sensitiveAutoAllowed));
            return viaPlan ? { ...e, note: 'À proposer par propose_actions : cet outil passe par un plan d’action validé par l’utilisateur.' } : e;
        }),
    };
}
