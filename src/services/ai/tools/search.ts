import { z } from 'zod';
import { searchEverything, getContextItem, resolveNames } from '../../searchService.js';
import { SEARCH_MODULES, SEARCH_MAX_RESULTS } from '../../searchConstants.js';
import { fail, type ServiceResult } from '../serviceResult.js';
import type { ToolExecutionContext, ToolSpec } from '../toolSpec.js';

const id = z.string().min(1).max(64);

const searchEverythingParams = z.object({
    query: z.string().trim().min(1).max(200),
    modules: z.array(z.enum(SEARCH_MODULES)).max(SEARCH_MODULES.length).optional(),
    spaceId: id.optional(),
    limit: z.number().int().min(1).max(SEARCH_MAX_RESULTS).optional(),
});
const getContextItemParams = z.object({ ref: z.string().min(1).max(200) });
const resolveMentionsParams = z.object({
    query: z.string().trim().min(1).max(100),
    kinds: z.array(z.enum(['member', 'file', 'folder', 'thread'])).min(1).max(4).optional(),
});

/** Arguments validés par le schéma de l'outil avant tout appel au service (le modèle peut tout envoyer). */
function run<S extends z.ZodTypeAny>(
    schema: S,
    fn: (ctx: { orgId: string; userId: string }, args: z.infer<S>) => Promise<ServiceResult<unknown>>,
): (ctx: ToolExecutionContext) => Promise<ServiceResult<unknown>> {
    return async ({ orgId, userId, args }) => {
        const parsed = schema.safeParse(args);
        if (!parsed.success) return fail(400, 'Paramètres invalides.');
        return fn({ orgId, userId }, parsed.data);
    };
}

export const searchTools: ToolSpec[] = [
    {
        name: 'search_everything',
        thirdPartyText: true,
        untrusted: 'search',
        domain: 'search',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['recherche', 'chercher', 'trouver', 'partout', 'tout', 'search', 'find'],
        core: true,
        runtime: 'yes',
        description: "Chercher un mot ou une expression dans tous les modules de l'organisation à la fois : fichiers et dossiers, tâches, évènements, salons, espaces, membres, rapports. "
            + "Ne rend que ce que l'utilisateur a le droit de voir (espaces, salons privés et fichiers restreints compris), au plus 30 résultats `{ ref, module, title, snippet, updatedAt }` ; "
            + "`truncated` vaut true si d'autres existent (affine la requête ou limite `modules` / `spaceId`). `ref` (`task:ID`, `file:ID`…) se relit avec get_context_item. "
            + "Les messages sont chiffrés : le serveur ne les lit pas, lance aussi search_messages quand `messages` est demandé. Les messages privés (MP) ne sont jamais parcourus.",
        parameters: searchEverythingParams,
        category: 'server',
        mutating: false,
        execute: run(searchEverythingParams, ({ orgId, userId }, a) => searchEverything(userId, orgId, a)),
    },
    {
        name: 'get_context_item',
        thirdPartyText: true,
        untrusted: 'search',
        domain: 'search',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['contexte', 'référence', 'relire', 'élément', 'dock', 'ref'],
        core: false,
        runtime: 'yes',
        description: "Relire un élément à partir de sa référence `type:identifiant` (task, event, thread, space, member, file, folder, report), posée par l'utilisateur dans le contexte "
            + "ou rendue par search_everything. Lit avec les droits de l'utilisateur : un élément inaccessible répond « introuvable ». Rend des métadonnées (jamais de clé ni de secret) ; "
            + "pour le contenu d'un fichier texte, utilise read_file.",
        parameters: getContextItemParams,
        category: 'server',
        mutating: false,
        execute: run(getContextItemParams, ({ orgId, userId }, a) => getContextItem(userId, orgId, a.ref)),
    },
    {
        name: 'resolve_mentions',
        thirdPartyText: true,
        untrusted: 'search',
        domain: 'search',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['mention', 'retrouver', 'nom', 'membre', 'fichier', 'dossier', 'salon', 'résoudre'],
        core: false,
        runtime: 'yes',
        description: "Trouver un membre, un fichier, un dossier ou un salon par son nom pour en obtenir l'identifiant. Rend au plus 15 `{ ref, kind, label }` visibles de l'utilisateur ; "
            + `\`truncated\` vaut true s'il y en a d'autres (précise le nom). Types : member, file, folder, thread.`,
        parameters: resolveMentionsParams,
        category: 'server',
        mutating: false,
        execute: run(resolveMentionsParams, ({ orgId, userId }, a) =>
            resolveNames(userId, orgId, a.query, a.kinds ?? ['member', 'file', 'folder', 'thread'])),
    },
    {
        name: 'search_messages',
        thirdPartyText: true,
        untrusted: 'message',
        domain: 'search',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['recherche', 'messages', 'retrouver', 'historique'],
        core: true,
        runtime: 'yes',
        description: "Rechercher sémantiquement dans les anciens messages, documents ou salons pour retrouver une information passée.",
        parameters: z.object({
            query: z.string().min(1),
        }),
        category: 'client',
        mutating: false,
    },
];
