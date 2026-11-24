import { toolRegistry } from './toolRegistry.js';
import { isSensitiveTool, type RuntimeToolSpec } from './toolSpec.js';

/**
 * L'org peut durcir n'importe quel outil (`ask`, `deny`) mais pas assouplir un outil sensible en `auto`
 * (L14 §1.3, PC42, PC86). Un nom inconnu du registre est refusé en `auto` (échec fermé : un outil exclu ou
 * mal orthographié ne reçoit jamais de passe-droit). Les gestes personnels (R2p, PC89) restent `auto`.
 */
export function forbiddenAutoTools(
    toolPolicy: Readonly<Record<string, string>> | undefined,
    tools: readonly RuntimeToolSpec[] = toolRegistry,
): string[] {
    if (!toolPolicy) return [];
    const bySpec = new Map(tools.map((t) => [t.name, t] as const));
    const refused: string[] = [];
    for (const [name, policy] of Object.entries(toolPolicy)) {
        if (policy !== 'auto') continue;
        const spec = bySpec.get(name);
        if (!spec || (spec.risk !== undefined && isSensitiveTool({ risk: spec.risk }))) {
            refused.push(name);
        }
    }
    return refused;
}
