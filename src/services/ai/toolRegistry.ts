import { z, type ZodTypeAny } from 'zod';
import { createTask, listMyTasks } from '../tasksService.js';
import { createSpaceMeta } from '../spacesService.js';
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

/**
 * Registre v1 — reprend les 7 tools existants, réévalués en category/mutating.
 * La liste sera étendue (Phase 3) une fois la boucle d'agent serveur en place.
 */
export const toolRegistry: ToolSpec[] = [
    {
        name: 'create_space',
        description: "Créer un nouvel espace de travail dans l'organisation courante.",
        parameters: z.object({
            name: z.string().min(1).max(255),
            logo: z.string().optional(),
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
    {
        name: 'read_documentation',
        description: "Lire la documentation officielle de Synco pour répondre aux questions sur le fonctionnement de l'application.",
        parameters: z.object({}),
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
        name: 'request_image_upload',
        description: "Demande à l'utilisateur de sélectionner et recadrer une image (ex: pour le logo d'un espace).",
        parameters: z.object({
            prompt: z.string().min(1),
        }),
        category: 'client',
        mutating: false,
        interactive: true,
    },
];

export function getToolSpec(name: string): ToolSpec | undefined {
    return toolRegistry.find((t) => t.name === name);
}
