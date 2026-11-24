import { z } from 'zod';
import { createTask, updateTask, deleteTask, getTask, listMyTasks } from '../../tasksService.js';
import type { ToolSpec } from '../toolSpec.js';

export const tasksTools: ToolSpec[] = [
    {
        name: 'create_task',
        domain: 'tasks',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['tâche', 'todo', 'créer', 'ajouter'],
        core: true,
        runtime: 'yes',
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
        name: 'read_tasks',
        domain: 'tasks',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['tâches', 'todo', 'lister', 'avancement'],
        core: true,
        runtime: 'yes',
        description: "Lire la liste des tâches (Todo) de l'utilisateur et de l'organisation pour faire un résumé ou vérifier l'avancement.",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId }) => listMyTasks(userId, orgId),
    },
    {
        name: 'get_task',
        domain: 'tasks',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['tâche', 'détail', 'statut', 'assignés'],
        core: false,
        runtime: 'yes',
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
        name: 'update_task',
        domain: 'tasks',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['tâche', 'modifier', 'titre', 'description', 'échéance'],
        core: false,
        runtime: 'yes',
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
        domain: 'tasks',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['tâche', 'terminer', 'terminée', 'done', 'clore'],
        core: false,
        runtime: 'yes',
        description: "Marquer une tâche comme terminée (statut DONE).",
        parameters: z.object({ taskId: z.string() }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            updateTask(userId, orgId, args.taskId, { status: 'DONE' }),
    },
    {
        name: 'delete_task',
        domain: 'tasks',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['tâche', 'supprimer', 'effacer'],
        core: false,
        runtime: 'yes',
        description: "Supprimer définitivement une tâche.",
        parameters: z.object({ taskId: z.string() }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) => deleteTask(userId, orgId, args.taskId),
    },
];
