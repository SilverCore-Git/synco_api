import { z } from 'zod';
import {
    createTask, createTaskInList, updateTask, deleteTask, getTask, listMyTasks, checkTodoModule,
    listSpaceTodoLists, listTodoListRefs, listMyArchivedTasks, listSpaceArchivedTasks, reorderMyTasks,
    createTodoList, updateTodoList, deleteTodoList,
    listTags, createTag, updateTag, deleteTag, linkFileToTask, unlinkFileFromTask,
} from '../../tasksService.js';
import { fail, ok, type ServiceResult } from '../serviceResult.js';
import type { ToolExecutionContext, ToolSpec } from '../toolSpec.js';
import { listSpaces } from '../../orgInfoService.js';

const normName = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

/**
 * L'espace demandé, parmi ceux que l'utilisateur voit : par identifiant, sinon par nom exact (casse et accents
 * ignorés). Le modèle passe souvent le nom affiché au lieu de l'id ; on l'accepte quand il est sans ambiguïté, et
 * sinon on lui dit précisément quoi faire (au lieu d'un « pas d'accès » qui le faisait tourner en rond).
 */
async function resolveSpaceId(userId: string, orgId: string, wanted: string): Promise<ServiceResult<string>> {
    const r = await listSpaces(userId, orgId);
    if (!r.ok) return r;
    const spaces = r.data as Array<{ id: string; name: string }>;
    if (spaces.some((sp) => sp.id === wanted)) return ok(wanted);
    const named = spaces.filter((sp) => normName(sp.name) === normName(wanted));
    if (named.length === 1) return ok(named[0]!.id);
    if (named.length > 1) {
        return fail(409, `Plusieurs espaces s'appellent « ${wanted} » : ${named.map((sp) => sp.id).join(', ')}. `
            + "Demande à l'utilisateur lequel (ask_question) puis passe son id comme spaceId.");
    }
    return fail(404, `Aucun espace « ${wanted} » parmi ceux de l'utilisateur. spaceId attend l'id rendu par list_spaces `
        + `(espaces : ${spaces.map((sp) => `${sp.name} = ${sp.id}`).join(' ; ') || 'aucun'}).`);
}

/**
 * La liste demandée : par identifiant, sinon par titre exact (casse et accents ignorés) parmi les listes de l'espace
 * visé, ou à défaut parmi les miennes et celles de mes espaces. Le modèle passait le titre affiché (« Félix ») comme
 * listId et recevait un « introuvable » qui l'envoyait vers spaceId, sans jamais retrouver la liste.
 * Rien ne correspond : `null`, l'appelant construit l'erreur (avec les listes disponibles).
 */
async function resolveListId(
    userId: string, orgId: string, wanted: string, spaceId?: string,
): Promise<ServiceResult<{ id: string | null; lists: Array<{ id: string; title: string }> }>> {
    const r = await listTodoListRefs(userId, orgId, spaceId);
    // Refus d'accès : createTaskInList le rendra, avec le même message que la route.
    if (!r.ok) return ok({ id: null, lists: [] });
    const lists = r.data;
    if (lists.some((l) => l.id === wanted)) return ok({ id: wanted, lists });
    const named = lists.filter((l) => normName(l.title) === normName(wanted));
    if (named.length === 1) return ok({ id: named[0]!.id, lists });
    if (named.length > 1) {
        return fail(409, `Plusieurs listes s'appellent « ${wanted} » : ${named.map((l) => l.id).join(', ')}. `
            + "Demande à l'utilisateur laquelle (ask_question) puis passe son id comme listId.");
    }
    return ok({ id: null, lists });
}

/** Messages de `createTaskInList` / `createTask` (tasksService) que l'outil reformule pour le modèle. */
const LIST_NOT_FOUND = 'List not found';
const PARENT_NOT_FOUND = 'Parent task not found';

/** Tâche parente introuvable : dire que c'est parentId qui est en cause (et non la liste ou l'espace). */
function explainParentError(r: ServiceResult<unknown>, parentId: string | undefined): ServiceResult<unknown> {
    if (r.ok || r.status !== 404 || r.error !== PARENT_NOT_FOUND || !parentId) return r;
    return fail(404, `parentId « ${parentId} » ne correspond à aucune tâche. Pour une tâche de premier niveau, omets parentId ; `
        + "pour une sous-tâche, parentId est l'id d'une tâche rendue par read_tasks ou list_task_lists.");
}

/** Plafond de lecture des outils de liste : au-delà, le résultat est tronqué et signalé (`truncated`). */
const READ_CAP = 200;

type Collections = { lists?: { tasks?: unknown[] }[]; unlistedTasks?: unknown[] };

/** Applique le plafond aux collections d'un résultat de listes (lu avec `take = READ_CAP + 1`). */
function capLists(result: ServiceResult<unknown>): ServiceResult<unknown> {
    if (!result.ok) return result;
    const data = result.data as Collections;
    let truncated = false;
    const cut = <T>(items: T[] | undefined): T[] => {
        const list = items ?? [];
        if (list.length > READ_CAP) truncated = true;
        return list.slice(0, READ_CAP);
    };
    const lists = cut(data.lists).map(l => ({ ...l, tasks: cut(l.tasks) }));
    const unlistedTasks = cut(data.unlistedTasks);
    return ok({ ...data, lists, unlistedTasks, truncated });
}

const id = z.string().min(1).max(100);
const colorHex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const taskStatus = z.enum(['TODO', 'IN_PROGRESS', 'DONE']);

/**
 * Exécution d'un outil de tâches : arguments validés par le schéma de l'outil, puis module Tâches contrôlé
 * comme le fait le middleware `checkTodoEnabled` des routes, puis le service que la route appelle aussi.
 */
function run<S extends z.ZodTypeAny>(
    schema: S,
    fn: (ctx: { orgId: string; userId: string }, args: z.infer<S>) => Promise<ServiceResult<unknown>>,
): (ctx: ToolExecutionContext) => Promise<ServiceResult<unknown>> {
    return async ({ orgId, userId, args }) => {
        const parsed = schema.safeParse(args);
        if (!parsed.success) return fail(400, 'Paramètres invalides.');
        const module = await checkTodoModule(orgId);
        if (!module.ok) return module;
        return fn({ orgId, userId }, parsed.data);
    };
}

const createTaskParams = z.object({
    title: z.string().min(1).max(200),
    description: z.string().max(5000).optional(),
    spaceId: z.string().min(1).max(200).optional().describe("Espace (projet) où créer la tâche : l'id rendu par list_spaces (le nom exact est accepté s'il est unique)."),
    listId: id.optional().describe("Liste de tâches (list_task_lists) : son id, ou son titre exact s'il est unique ; jamais un identifiant d'espace."),
    parentId: id.optional().describe("Seulement pour une sous-tâche : l'id de la tâche parente (read_tasks, list_task_lists) ; jamais l'id d'une liste ou d'un espace."),
    tagIds: z.array(id).max(20).optional(),
});
const getTaskParams = z.object({ taskId: id });
const updateTaskParams = z.object({
    taskId: id,
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(5000).optional(),
    dueDate: z.string().datetime().nullable().optional(),
    assigneeIds: z.array(id).max(200).optional(),
    tagIds: z.array(id).max(20).optional(),
});
const completeTaskParams = z.object({ taskId: id });
const deleteTaskParams = z.object({ taskId: id });
const spaceRef = z.string().min(1).max(200).describe("Espace : l'id rendu par list_spaces (le nom exact est accepté s'il est unique).");
const listTaskListsParams = z.object({ spaceId: spaceRef.optional() });
const listArchivedParams = z.object({ spaceId: spaceRef.optional(), limit: z.number().int().min(1).max(200).optional() });
const reorderParams = z.object({ order: z.array(id).min(1).max(500) });
const createListParams = z.object({
    title: z.string().min(1).max(200),
    description: z.string().max(5000).optional(),
    spaceId: id.optional(),
    assigneeId: id.optional(),
});
const updateListParams = z.object({
    listId: id,
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(5000).nullable().optional(),
    assigneeId: id.nullable().optional(),
});
const deleteListParams = z.object({ listId: id });
const noParams = z.object({});
const createTagParams = z.object({ name: z.string().min(1).max(40), color: colorHex.optional() });
const updateTagParams = z.object({ tagId: id, name: z.string().min(1).max(40).optional(), color: colorHex.optional() });
const deleteTagParams = z.object({ tagId: id });
const taskFileParams = z.object({ taskId: id, fileId: id });

export const tasksTools: ToolSpec[] = [
    {
        name: 'create_task',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['tâche', 'todo', 'créer', 'ajouter', 'sous-tâche', 'subtask'],
        core: true,
        runtime: 'yes',
        description: "Créer une tâche (Todo). Dans un espace/projet : spaceId (list_spaces) ; dans une liste précise de cet espace : "
            + "listId (list_task_lists). Sans l'un ni l'autre : tâche de l'organisation. Sous-tâche : parentId (elle reste dans "
            + "l'espace de sa parente). Étiquettes : tagIds.",
        parameters: createTaskParams,
        category: 'server',
        mutating: true,
        execute: run(createTaskParams, async ({ orgId, userId }, a) => {
            const input = { title: a.title, description: a.description, parentTaskId: a.parentId, tagIds: a.tagIds };
            let spaceId: string | undefined;
            if (a.spaceId && !a.parentId) {
                const resolved = await resolveSpaceId(userId, orgId, a.spaceId);
                if (!resolved.ok) return resolved;
                spaceId = resolved.data;
            }
            const scoped = spaceId ? { ...input, spaceId } : input;
            if (!a.listId) return explainParentError(await createTask(userId, orgId, scoped), a.parentId);
            const list = await resolveListId(userId, orgId, a.listId, spaceId);
            if (!list.ok) return list;
            const available = (): string => list.data.lists.slice(0, 50).map((l) => `${l.title} = ${l.id}`).join(' ; ') || 'aucune';
            const notFound = (): ServiceResult<unknown> => fail(404, `Aucune liste « ${a.listId} »${spaceId ? ' dans cet espace' : ''}. `
                + `listId attend l'id (ou le titre exact) d'une liste rendue par list_task_lists (listes : ${available()}). `
                + "Un identifiant d'espace va dans spaceId, sans listId.");
            // L'id de la liste passé aussi comme parentId : le 404 « tâche parente » se lisait comme une liste introuvable.
            if (a.parentId && (a.parentId === a.listId || a.parentId === list.data.id)) {
                return fail(400, `parentId « ${a.parentId} » est l'identifiant d'une liste, pas d'une tâche. Pour une tâche de `
                    + 'premier niveau dans cette liste, omets parentId ; pour une sous-tâche, parentId est l\'id de la tâche parente.');
            }
            if (spaceId && list.data.id === null) {
                // Pas dans l'espace demandé : la liste existe-t-elle ailleurs (perso, autre espace) ? createTaskInList
                // y créerait la tâche en silence, hors de l'espace voulu.
                const elsewhere = await resolveListId(userId, orgId, a.listId);
                if (!elsewhere.ok) return elsewhere;
                if (elsewhere.data.id === null) return notFound();
                return fail(400, `La liste « ${a.listId} » n'est pas dans cet espace. Retire spaceId pour créer la tâche dans `
                    + `cette liste, ou choisis une liste de l'espace (listes : ${available()}).`);
            }
            const r = await createTaskInList(userId, orgId, list.data.id ?? a.listId, scoped);
            // Seule une liste introuvable devient « Aucune liste » ; les autres 404 (tâche parente…) gardent leur sens.
            if (!r.ok && r.status === 404 && r.error === LIST_NOT_FOUND) return notFound();
            return explainParentError(r, a.parentId);
        }),
    },
    {
        name: 'read_tasks',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['tâches', 'todo', 'lister', 'avancement'],
        core: true,
        runtime: 'yes',
        description: "Lire la liste des tâches (Todo) de l'utilisateur et de l'organisation pour faire un résumé ou vérifier l'avancement.",
        parameters: noParams,
        category: 'server',
        mutating: false,
        execute: run(noParams, async ({ orgId, userId }) => capLists(await listMyTasks(userId, orgId, READ_CAP + 1))),
    },
    {
        name: 'get_task',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['tâche', 'détail', 'statut', 'assignés'],
        core: false,
        runtime: 'yes',
        description: "Lire le détail d'une tâche précise (titre, description, statut, assignés) à partir de son identifiant.",
        parameters: getTaskParams,
        category: 'server',
        mutating: false,
        // getTask(userId, orgId, taskId) : l'ordre des paramètres a déjà causé un échec silencieux (audit P26).
        execute: run(getTaskParams, ({ orgId, userId }, args) => getTask(userId, orgId, args.taskId)),
    },
    {
        name: 'update_task',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['tâche', 'modifier', 'titre', 'description', 'échéance', 'assigner', 'étiquette'],
        core: false,
        runtime: 'yes',
        description: "Modifier le titre, la description, l'échéance, les assignés ou les étiquettes d'une tâche existante.",
        parameters: updateTaskParams,
        category: 'server',
        mutating: true,
        execute: run(updateTaskParams, ({ orgId, userId }, a) => {
            const { taskId, ...changes } = a;
            return updateTask(userId, orgId, taskId, changes);
        }),
    },
    {
        name: 'complete_task',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['tâche', 'terminer', 'terminée', 'done', 'clore'],
        core: false,
        runtime: 'yes',
        description: "Marquer une tâche comme terminée (statut DONE).",
        parameters: completeTaskParams,
        category: 'server',
        mutating: true,
        execute: run(completeTaskParams, ({ orgId, userId }, a) => updateTask(userId, orgId, a.taskId, { status: taskStatus.enum.DONE })),
    },
    {
        name: 'delete_task',
        thirdPartyText: false,
        domain: 'tasks',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['tâche', 'supprimer', 'effacer'],
        core: false,
        runtime: 'yes',
        description: "Supprimer définitivement une tâche (et ses sous-tâches).",
        parameters: deleteTaskParams,
        category: 'server',
        mutating: true,
        execute: run(deleteTaskParams, ({ orgId, userId }, a) => deleteTask(userId, orgId, a.taskId)),
    },
    {
        name: 'list_task_lists',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['liste', 'listes', 'tâches', 'espace', 'kanban'],
        core: false,
        runtime: 'yes',
        description: "Lister les listes de tâches et leurs tâches : les miennes, ou celles d'un espace (spaceId).",
        parameters: listTaskListsParams,
        category: 'server',
        mutating: false,
        execute: run(listTaskListsParams, async ({ orgId, userId }, a) => {
            if (!a.spaceId) return capLists(await listMyTasks(userId, orgId, READ_CAP + 1));
            const space = await resolveSpaceId(userId, orgId, a.spaceId);
            if (!space.ok) return space;
            return capLists(await listSpaceTodoLists(userId, orgId, space.data, READ_CAP + 1));
        }),
    },
    {
        name: 'list_archived_tasks',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['archivées', 'archive', 'tâches', 'historique'],
        core: false,
        runtime: 'yes',
        description: "Lister les tâches archivées (les miennes, ou celles d'un espace avec spaceId), les plus récemment archivées d'abord.",
        parameters: listArchivedParams,
        category: 'server',
        mutating: false,
        execute: run(listArchivedParams, async ({ orgId, userId }, a) => {
            const limit = a.limit ?? 50;
            let spaceId: string | undefined;
            if (a.spaceId) {
                const space = await resolveSpaceId(userId, orgId, a.spaceId);
                if (!space.ok) return space;
                spaceId = space.data;
            }
            const res = spaceId ? await listSpaceArchivedTasks(userId, orgId, spaceId, limit + 1) : await listMyArchivedTasks(userId, orgId, limit + 1);
            if (!res.ok) return res;
            const all: unknown[] = res.data.archivedTasks;
            return ok({ archivedTasks: all.slice(0, limit), truncated: all.length > limit });
        }),
    },
    {
        name: 'reorder_my_tasks',
        thirdPartyText: false,
        domain: 'tasks',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['ordre', 'réordonner', 'trier', 'priorité', 'tâches'],
        core: false,
        runtime: 'yes',
        description: "Réordonner mes tâches (ordre personnel, sans effet pour les autres) : la liste des identifiants dans le nouvel ordre.",
        parameters: reorderParams,
        category: 'server',
        mutating: true,
        execute: run(reorderParams, ({ orgId, userId }, a) => reorderMyTasks(userId, orgId, a.order)),
    },
    {
        name: 'create_task_list',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['liste', 'créer', 'colonne', 'tâches'],
        core: false,
        runtime: 'yes',
        description: "Créer une liste de tâches, dans un espace (spaceId) ou personnelle, éventuellement assignée à un membre.",
        parameters: createListParams,
        category: 'server',
        mutating: true,
        execute: run(createListParams, ({ orgId, userId }, a) => createTodoList(userId, orgId, a)),
    },
    {
        name: 'update_task_list',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['liste', 'renommer', 'modifier', 'tâches'],
        core: false,
        runtime: 'yes',
        description: "Renommer une liste de tâches ou modifier sa description et son assigné.",
        parameters: updateListParams,
        category: 'server',
        mutating: true,
        execute: run(updateListParams, ({ orgId, userId }, a) => {
            const { listId, ...changes } = a;
            return updateTodoList(userId, orgId, listId, changes);
        }),
    },
    {
        name: 'delete_task_list',
        thirdPartyText: false,
        domain: 'tasks',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['liste', 'supprimer', 'effacer', 'tâches'],
        core: false,
        runtime: 'yes',
        description: "Supprimer une liste de tâches et toutes les tâches qu'elle contient.",
        parameters: deleteListParams,
        category: 'server',
        mutating: true,
        execute: run(deleteListParams, ({ orgId, userId }, a) => deleteTodoList(userId, orgId, a.listId)),
    },
    {
        name: 'list_task_tags',
        thirdPartyText: true,
        untrusted: 'task_tag',
        domain: 'tasks',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['étiquette', 'étiquettes', 'tag', 'tags', 'label'],
        core: false,
        runtime: 'yes',
        description: "Lister les étiquettes de tâches de l'organisation.",
        parameters: noParams,
        category: 'server',
        mutating: false,
        execute: run(noParams, async ({ orgId, userId }) => {
            const res = await listTags(userId, orgId, READ_CAP + 1);
            if (!res.ok) return res;
            const all: unknown[] = res.data;
            return ok({ tags: all.slice(0, READ_CAP), truncated: all.length > READ_CAP });
        }),
    },
    {
        name: 'create_task_tag',
        thirdPartyText: false,
        domain: 'tasks',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['étiquette', 'tag', 'créer', 'label'],
        core: false,
        runtime: 'yes',
        description: "Créer une étiquette de tâches (nom, couleur hexadécimale #rrggbb facultative).",
        parameters: createTagParams,
        category: 'server',
        mutating: true,
        execute: run(createTagParams, ({ orgId, userId }, a) => createTag(userId, orgId, a)),
    },
    {
        name: 'update_task_tag',
        thirdPartyText: true,
        untrusted: 'task_tag',
        domain: 'tasks',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['étiquette', 'tag', 'renommer', 'couleur', 'modifier'],
        core: false,
        runtime: 'yes',
        description: "Renommer une étiquette de tâches ou changer sa couleur.",
        parameters: updateTagParams,
        category: 'server',
        mutating: true,
        execute: run(updateTagParams, ({ orgId, userId }, a) => {
            const { tagId, ...changes } = a;
            return updateTag(userId, orgId, tagId, changes);
        }),
    },
    {
        name: 'delete_task_tag',
        thirdPartyText: false,
        domain: 'tasks',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['étiquette', 'tag', 'supprimer', 'effacer'],
        core: false,
        runtime: 'yes',
        description: "Supprimer une étiquette de tâches ; elle est retirée de toutes les tâches.",
        parameters: deleteTagParams,
        category: 'server',
        mutating: true,
        execute: run(deleteTagParams, ({ orgId, userId }, a) => deleteTag(userId, orgId, a.tagId)),
    },
    {
        name: 'attach_file_to_task',
        thirdPartyText: true,
        untrusted: 'task',
        domain: 'tasks',
        // R4 : nom, type et taille d'un fichier (MP, autre espace) deviennent lisibles par tous les lecteurs de la tâche.
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['fichier', 'joindre', 'pièce jointe', 'lier', 'tâche'],
        core: false,
        runtime: 'yes',
        description: "Joindre à une tâche un fichier existant de l'organisation (lien, le fichier n'est pas copié).",
        parameters: taskFileParams,
        category: 'server',
        mutating: true,
        execute: run(taskFileParams, ({ orgId, userId }, a) => linkFileToTask(userId, orgId, a.taskId, a.fileId)),
    },
    {
        name: 'detach_file_from_task',
        thirdPartyText: false,
        domain: 'tasks',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['fichier', 'détacher', 'retirer', 'pièce jointe', 'tâche'],
        core: false,
        runtime: 'yes',
        description: "Détacher un fichier d'une tâche (le fichier lui-même n'est jamais supprimé).",
        parameters: taskFileParams,
        category: 'server',
        mutating: true,
        execute: run(taskFileParams, ({ orgId, userId }, a) => unlinkFileFromTask(userId, orgId, a.taskId, a.fileId)),
    },
];
