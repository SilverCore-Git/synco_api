import { EXCLUDED_TOOL_NAMES, isExcludedTool, isDmToolName, isSensitiveRisk, SENSITIVE_AUTO_ALLOWED_TOOLS, type ToolSpec } from './toolSpec.js';
import { tasksTools } from './tools/tasks.js';
import { agendaTools } from './tools/agenda.js';
import { spacesTools } from './tools/spaces.js';
import { threadsTools } from './tools/threads.js';
import { messagesTools } from './tools/messages.js';
import { filesTools } from './tools/files.js';
import { membersTools } from './tools/members.js';
import { notificationsTools } from './tools/notifications.js';
import { reportsTools } from './tools/reports.js';
import { supportTools } from './tools/support.js';
import { searchTools } from './tools/search.js';
import { webTools } from './tools/web.js';
import { agentTools } from './tools/agent.js';
import { orgConfigTools } from './tools/orgConfig.js';
import { dropPlaceholderArgs } from './toolArgs.js';

export type {
    ToolCategory, ToolExecutionContext, ToolSpec, ToolDomain, ToolRisk, ToolDefaultPolicy, ToolRuntime, RuntimeToolSpec,
} from './toolSpec.js';

/**
 * Registre des outils : concaténation des fichiers `tools/<domaine>.ts` (un par domaine, L14 §6.3).
 * Aucun outil ne se déclare ici : un lot de domaine n'écrit que son fichier.
 *
 * Piège connu : `z.toJSONSchema` lève une exception sur un champ `z.date()`. Le manifeste étant calculé
 * au chargement des modules, un champ Date dans un outil casse tout le serveur : utiliser
 * `z.iso.datetime()` (voir le commentaire de `tools/reports.ts`).
 */
/**
 * Toute exécution passe par ici (route, boucle serveur, runtime) : les champs facultatifs « de remplissage » que
 * certains modèles envoient (`" "`, `","`, `"null"`) sont retirés avant la validation de l'outil.
 */
function withPlaceholderArgsDropped(spec: ToolSpec): ToolSpec {
    const run = spec.execute;
    if (!run) return spec;
    return { ...spec, execute: (ctx) => run({ ...ctx, args: dropPlaceholderArgs(spec.parameters, ctx.args) }) };
}

export const toolRegistry: ToolSpec[] = [
    ...tasksTools,
    ...agendaTools,
    ...spacesTools,
    ...threadsTools,
    ...messagesTools,
    ...filesTools,
    ...membersTools,
    ...notificationsTools,
    ...reportsTools,
    ...supportTools,
    ...searchTools,
    ...webTools,
    ...agentTools,
    ...orgConfigTools,
].map(withPlaceholderArgsDropped);

/**
 * Contrôles du registre, faits au chargement (et testés) : noms uniques, aucun outil exclu (PC87), aucun outil
 * sensible en `auto` hors exception explicite (12 §4.1), exception réservée à la liste fermée, domaine MP en
 * `device_only` (EX-13), texte de tiers toujours enveloppé (`untrusted`).
 */
export function registryProblems(tools: readonly ToolSpec[], excluded: readonly string[] = EXCLUDED_TOOL_NAMES): string[] {
    const seen = new Set<string>();
    const problems: string[] = [];
    for (const t of tools) {
        if (seen.has(t.name)) problems.push(`nom en double : ${t.name}`);
        seen.add(t.name);
        if (isExcludedTool(t.name, excluded)) problems.push(`outil exclu présent : ${t.name}`);
        if (isSensitiveRisk(t.risk) && t.defaultPolicy === 'auto' && t.sensitiveAutoAllowed !== true) {
            problems.push(`outil sensible en auto sans exception explicite : ${t.name}`);
        }
        if (t.sensitiveAutoAllowed === true && !SENSITIVE_AUTO_ALLOWED_TOOLS.includes(t.name)) {
            problems.push(`exception auto hors liste fermée : ${t.name}`);
        }
        if (isDmToolName(t.name) && t.runtime !== 'device_only') problems.push(`outil MP exécutable par le runtime (EX-13) : ${t.name}`);
        if (t.thirdPartyText && !t.untrusted) problems.push(`texte de tiers sans enveloppe untrusted : ${t.name}`);
    }
    return problems;
}

const problems = registryProblems(toolRegistry);
if (problems.length > 0) throw new Error(`Registre des outils invalide : ${problems.join(' ; ')}`);

export function getToolSpec(name: string): ToolSpec | undefined {
    if (isExcludedTool(name)) return undefined;
    return toolRegistry.find((t) => t.name === name);
}
