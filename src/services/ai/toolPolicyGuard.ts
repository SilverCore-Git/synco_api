import { toolRegistry } from './toolRegistry.js';
import { requiresConfirmation, type RuntimeToolSpec } from './toolSpec.js';

/**
 * L'org peut durcir n'importe quel outil (`ask`, `deny`) mais pas assouplir un outil sensible en `auto`
 * (L14 §1.3, PC42, PC86, 12 §4.1 règle 2). Les gestes personnels (R2p, PC89) et les deux outils web
 * (exception explicite) restent `auto`.
 *
 * Un nom inconnu du registre en `auto` (outil exclu, retiré ou mal orthographié) est **retiré** de la
 * politique au lieu de refuser toute la requête, et ne reçoit jamais d'`auto` effectif (`effectiveToolPolicy`).
 */
export function sanitizeToolPolicy<P extends string>(
    toolPolicy: Readonly<Record<string, P>> | undefined,
    tools: readonly RuntimeToolSpec[] = toolRegistry,
): { policy: Record<string, P>; sensitiveAuto: string[]; droppedUnknown: string[] } {
    const bySpec = new Map(tools.map((t) => [t.name, t] as const));
    const policy: Record<string, P> = {};
    const sensitiveAuto: string[] = [];
    const droppedUnknown: string[] = [];
    for (const [name, value] of Object.entries(toolPolicy ?? {})) {
        const spec = bySpec.get(name);
        if (value === 'auto' && !spec) { droppedUnknown.push(name); continue; }
        if (value === 'auto' && requiresConfirmation(spec!)) sensitiveAuto.push(name);
        policy[name] = value;
    }
    return { policy, sensitiveAuto, droppedUnknown };
}
