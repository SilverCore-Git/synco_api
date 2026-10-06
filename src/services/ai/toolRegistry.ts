import { z, type ZodTypeAny } from 'zod';
import { createTask, updateTask, deleteTask, getTask, listMyTasks } from '../tasksService.js';
import { createSpaceMeta, updateSpaceMeta } from '../spacesService.js';
import { listSpaces, listThreads, listMembers } from '../orgInfoService.js';
import type { ServiceResult } from './serviceResult.js';

export type ToolCategory = 'server' | 'client';

export interface ToolExecutionContext {
    orgId: string;
    userId: string;
    args: any;
}

export interface ToolSpec {
    name: string;
    description: string;
    parameters: ZodTypeAny;
    /** 'server': exécuté par le backend pour les providers pilotés serveur (OpenAI/Mistral/Gemini).
     *  'client': toujours exécuté par le frontend (contenu E2EE réel ou cérémonie de clé), quel que soit le provider. */
    category: ToolCategory;
    /** false: auto-exécuté, rendu comme carte repliée. true: nécessite une confirmation Accept/Refuse. */
    mutating: boolean;
    /** true: ni auto-exec ni accept/refuse — l'UI affiche un widget dédié (ex: upload d'image). */
    interactive?: boolean;
    /** Uniquement pour category:'server'. */
    execute?: (ctx: ToolExecutionContext) => Promise<ServiceResult<any>>;
}

export const toolRegistry: ToolSpec[] = [
    {
        name: 'create_space',
        description: "Créer un nouvel espace de travail dans l'organisation courante.",
        parameters: z.object({
            name: z.string().min(1).max(255),
            logo: z.string().optional().describe(
                "Soit le nom d'une icône Bootstrap Icons (ex: bi-folder, bi-star, bi-rocket) en solution rapide, "
                + "soit l'identifiant temporaire renvoyé par l'outil 'request_image_upload' (ex: 'img_12345') si "
                + "l'utilisateur veut une image personnalisée pour ce logo — dans ce cas, appelle "
                + "'request_image_upload' AVANT 'create_space' et réutilise l'identifiant obtenu ici."
            ),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            createSpaceMeta(userId, orgId, { name: args.name, logo: args.logo }),
    },
    {
        name: 'search_messages',
        description: "Rechercher sémantiquement dans les anciens messages, documents ou salons pour retrouver une information passée.",
        parameters: z.object({
            query: z.string().min(1),
        }),
        category: 'client',
        mutating: false,
    },
    {
        name: 'create_task',
        description: "Créer une nouvelle tâche (Todo) pour l'organisation.",
        parameters: z.object({
            title: z.string().min(1),
            description: z.string().optional(),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            createTask(userId, orgId, { title: args.title, description: args.description }),
    },
    {
        name: 'create_thread',
        description: "Créer un ou plusieurs salons de discussion (textuel sécurisé ou vocal) dans un espace existant, ou à la racine de l'organisation.",
        parameters: z.object({
            threads: z.array(z.object({
                name: z.string().min(1),
                type: z.enum(['text', 'voice']),
                spaceId: z.string().optional(),
            })).min(1),
        }),
        category: 'client',
        mutating: true,
    },
    // Les trois outils de documentation sont category:'client' : les fichiers
    // markdown sont embarqués dans le bundle de synco_app (dossier `doc/`), pas
    // servis par l'API. Le backend n'a donc rien à exécuter, il se contente de
    // déclarer leur signature aux providers pilotés serveur.
    {
        name: 'list_documentation',
        description: "Lister TOUS les chapitres de documentation Synco disponibles (guide utilisateur et documentation de sécurité), avec leur identifiant et un résumé. À appeler en premier pour toute question sur une partie de l'application : repère ensuite tous les chapitres dont le titre/résumé recoupe le sujet (souvent plusieurs) et lis chacun avec 'read_documentation'.",
        parameters: z.object({}),
        category: 'client',
        mutating: false,
    },
    {
        name: 'read_documentation',
        description: "Lire le contenu COMPLET d'un chapitre de la documentation officielle de Synco (fonctionnement de l'application, sécurité, chiffrement), désigné par son identifiant obtenu via 'list_documentation'. Si plusieurs chapitres sont pertinents pour la question, appelle cet outil sur chacun avant de répondre : une réponse fondée sur un chapitre complet est plus fiable que sur de simples extraits de recherche. Sans identifiant, renvoie la liste des chapitres disponibles.",
        parameters: z.object({
            docId: z.string().optional(),
        }),
        category: 'client',
        mutating: false,
    },
    {
        name: 'search_documentation',
        description: "Rechercher un mot ou une expression dans toute la documentation Synco (guide + sécurité) et obtenir des extraits tronqués, en nombre limité, avec leur chapitre d'origine. À utiliser seulement en complément de 'list_documentation', quand aucun titre de chapitre ne correspond clairement à la question — pas comme premier réflexe, et ne pas se contenter des extraits : lire ensuite le chapitre identifié en entier avec 'read_documentation'.",
        parameters: z.object({
            query: z.string().min(1),
        }),
        category: 'client',
        mutating: false,
    },
    {
        name: 'read_tasks',
        description: "Lire la liste des tâches (Todo) de l'utilisateur et de l'organisation pour faire un résumé ou vérifier l'avancement.",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId }) => listMyTasks(userId, orgId),
    },
    {
        name: 'get_task',
        description: "Lire le détail d'une tâche précise (titre, description, statut, assignés) à partir de son identifiant.",
        parameters: z.object({ taskId: z.string() }),
        category: 'server',
        mutating: false,
        // getTask(userId, orgId, taskId) — le paramètre userId a été ajouté par
        // le correctif N1 sans mettre à jour cet appelant, qui passait donc
        // userId = orgId, orgId = taskId, taskId = undefined et échouait à
        // chaque invocation (audit P26, fail-closed).
        execute: async ({ orgId, userId, args }) => getTask(userId, orgId, args.taskId),
    },
    {
        name: 'list_spaces',
        description: "Lister les espaces de travail existants dans l'organisation.",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId }) => listSpaces(userId, orgId),
    },
    {
        name: 'list_threads',
        description: "Lister les salons (textuels ou vocaux) d'un espace, ou les salons publics de l'accueil de l'organisation si aucun espace n'est précisé.",
        parameters: z.object({ spaceId: z.string().optional() }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) => listThreads(userId, orgId, args.spaceId),
    },
    {
        name: 'list_members',
        description: "Lister les membres de l'organisation.",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: async ({ orgId }) => listMembers(orgId),
    },
    {
        name: 'update_task',
        description: "Modifier le titre, la description, l'échéance ou les assignés d'une tâche existante.",
        parameters: z.object({
            taskId: z.string(),
            title: z.string().optional(),
            description: z.string().optional(),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            updateTask(userId, orgId, args.taskId, { title: args.title, description: args.description }),
    },
    {
        name: 'complete_task',
        description: "Marquer une tâche comme terminée (statut DONE).",
        parameters: z.object({ taskId: z.string() }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            updateTask(userId, orgId, args.taskId, { status: 'DONE' }),
    },
    {
        name: 'delete_task',
        description: "Supprimer définitivement une tâche.",
        parameters: z.object({ taskId: z.string() }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) => deleteTask(userId, orgId, args.taskId),
    },
    {
        name: 'update_space',
        description: "Renommer un espace de travail existant ou changer son icône.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().optional(),
            logo: z.string().optional().describe(
                "Soit le nom d'une icône Bootstrap Icons (ex: bi-folder, bi-star), soit l'identifiant temporaire "
                + "renvoyé par 'request_image_upload' si l'utilisateur veut une image personnalisée."
            ),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ userId, args }) => updateSpaceMeta(userId, args.spaceId, { name: args.name, logo: args.logo }),
    },
    {
        // Catégorie 'client' obligatoire : le contenu est chiffré de bout en bout
        // côté navigateur avant l'upload, le serveur ne peut pas le produire.
        // La liste des extensions fait référence à synco_app/src/assets/utils/
        // textFileFormats.ts, qui valide pour de vrai à l'exécution.
        name: 'create_file',
        description: "Créer un fichier texte UTF-8 dans l'espace Fichiers d'un espace de travail. "
            + "Extensions autorisées : txt, md, log, csv, json, xml, yml, ini, sql, html, css, scss, js, ts, vue, py, sh, java, c, cpp, cs, php, go, rs, rb. "
            + "Utilise list_spaces pour connaître les spaceId. Le résultat contient l'identifiant du fichier créé : "
            + "insère-le dans ta réponse sous la forme <file:IDENTIFIANT> pour que l'utilisateur voie une carte cliquable vers ce fichier.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().min(1).max(255),
            content: z.string().optional(),
            folderId: z.string().optional(),
        }),
        category: 'client',
        mutating: true,
    },
    {
        // 'client' aussi : même route et mêmes permissions que la création
        // manuelle depuis le gestionnaire de fichiers, donc aucune logique
        // d'autorisation à redupliquer côté serveur.
        name: 'create_folder',
        description: "Créer un dossier dans l'espace Fichiers d'un espace de travail. "
            + "Utilise list_spaces pour connaître les spaceId. parentFolderId permet de créer un sous-dossier.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().min(1).max(255),
            parentFolderId: z.string().optional(),
        }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'request_image_upload',
        description: "Demande à l'utilisateur de sélectionner et recadrer une image (ex: pour le logo d'un espace). "
            + "Met l'IA en pause et affiche une interface de recadrage. Une fois l'image validée, l'outil retourne "
            + "un identifiant temporaire (ex: 'img_12345') à réutiliser ensuite dans le champ 'logo' de "
            + "'create_space' ou 'update_space'. Préfère cet outil à un simple choix d'icône dès que l'utilisateur "
            + "mentionne vouloir une image, un logo personnalisé, ou un upload.",
        parameters: z.object({
            prompt: z.string().min(1).describe(
                "Le message à afficher à l'utilisateur (ex: 'Dépose le logo pour l'espace Marketing')."
            ),
        }),
        category: 'client',
        mutating: false,
        interactive: true,
    },
    {
        name: 'ask_question',
        description: "Poser une question à l'utilisateur quand une information manque ou qu'un choix doit être tranché avant de continuer. "
            + "Appelle CET OUTIL plutôt que de poser la question dans ta réponse en texte libre : c'est ce qui affiche l'interface "
            + "de question dédiée et met la conversation en pause jusqu'à la réponse (une question en texte libre n'interrompt rien et "
            + "l'IA repart sans attendre). Propose 'options' pour des choix courts (boutons de réponse rapide) ; l'utilisateur peut "
            + "toujours répondre en texte libre à la place.",
        parameters: z.object({
            question: z.string().min(1).describe("La question posée à l'utilisateur."),
            options: z.array(z.string().min(1)).max(6).optional().describe(
                "Optionnel. Jusqu'à 6 choix courts proposés comme boutons de réponse rapide."
            ),
        }),
        category: 'client',
        mutating: false,
        interactive: true,
    },
];

export function getToolSpec(name: string): ToolSpec | undefined {
    return toolRegistry.find((t) => t.name === name);
}
