import getPermission from '@/utils/getPermission.js';
import { canAccessStoredFile, canAccessFolder } from '@/cdn/fileAccess.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { checkTodoModule, listMyTasks, listSpaceTodoLists, getTask } from './tasksService.js';
import { checkAgendaModule, listEvents, getEvent } from './agendaService.js';
import { ensureSpaceInOrg, getSpace } from './spacesService.js';
import { listSpaces, listThreads } from './orgInfoService.js';
import { ensureThreadInOrg, getThread } from './threadsService.js';
import { listMembersPage, getMemberProfile } from './orgService.js';
import { ensureFilesEnabled, listSpaceFiles } from './filesService.js';
import { listActivityReportsForAgent } from './activityReportService.js';
import { getMentionFile, getMentionFolder } from './mentionsService.js';
import { SEARCH_MODULES, SEARCH_MAX_RESULTS, SEARCH_DEFAULT_RESULTS, CONTEXT_KINDS, type SearchModule, type ContextKind } from './searchConstants.js';

/**
 * Recherche transversale de l'agent (L14 §7.1) : un appel par module, TOUJOURS au travers des services de
 * lecture des domaines (jamais de requête propre), chacun appliquant les droits de l'utilisateur. Les champs
 * (titres, noms, descriptions) sont chiffrés au repos : le filtre se fait en mémoire sur des lectures bornées.
 * Les messages sont chiffrés de bout en bout : le serveur ne les lit pas, la recherche passe par `search_messages`
 * (index de l'appareil). Les messages privés (MP) ne sont jamais parcourus.
 */

export { SEARCH_MODULES, SEARCH_MAX_RESULTS, SEARCH_DEFAULT_RESULTS, CONTEXT_KINDS } from './searchConstants.js';
export type { SearchModule, ContextKind } from './searchConstants.js';
/** Résultats retenus par module avant la fusion : un seul module ne remplit pas toute la réponse. */
export const SEARCH_PER_MODULE = 15;
/** Espaces parcourus pour les modules par espace (tâches, salons, fichiers) quand aucun `spaceId` n'est donné. */
export const SEARCH_MAX_SPACES = 20;
export const SNIPPET_MAX = 300;
const TITLE_MAX = 200;
const TASK_TAKE = 200;
/** Fenêtre d'agenda parcourue : de 30 jours avant à 120 jours après aujourd'hui. */
const EVENT_PAST_DAYS = 30;
const EVENT_FUTURE_DAYS = 120;

export interface SearchHit {
    /** `kind:id` : se relit par `get_context_item`. */
    ref: string;
    module: SearchModule;
    title: string;
    snippet: string;
    updatedAt: string | null;
}

export interface SearchSkipped { module: SearchModule; reason: 'module_disabled' | 'no_access' | 'not_space_scoped' | 'error' }

export interface SearchEverythingInput { query: string; modules?: SearchModule[]; spaceId?: string; limit?: number }

export interface SearchEverythingResult {
    hits: SearchHit[];
    truncated: boolean;
    skipped: SearchSkipped[];
    /** Présent quand `messages` est demandé : leur contenu est chiffré, l'appelant (appareil ou worker) doit lancer `search_messages`. */
    messages?: { delegated: true; tool: 'search_messages'; note: string };
}

interface Candidate extends SearchHit { score: number }
interface ModuleOutcome { candidates: Candidate[]; truncated: boolean }
type ModuleRun = ModuleOutcome | { skipped: SearchSkipped['reason'] };

/** Minuscules sans accents : « reunion » trouve « Réunion ». */
export function fold(text: string): string {
    return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Pertinence textuelle : titre exact > début du titre > début d'un mot > contenu du titre > autre champ. 0 : pas de correspondance. */
export function relevance(needle: string, title: string, others: Array<string | null | undefined> = []): number {
    const t = fold(title);
    if (t === needle) return 100;
    if (t.startsWith(needle)) return 80;
    if (t.includes(` ${needle}`)) return 60;
    if (t.includes(needle)) return 40;
    return others.some(o => o && fold(o).includes(needle)) ? 10 : 0;
}

/** Extrait de ≤ 300 caractères autour de la première occurrence ; sinon le début du texte. */
export function snippetAround(needle: string, ...texts: Array<string | null | undefined>): string {
    for (const text of texts) {
        if (!text) continue;
        const flat = text.replace(/\s+/g, ' ').trim();
        // `fold` conserve la longueur pour le français courant ; sinon on retombe sur le début du texte.
        const folded = fold(flat);
        const at = folded.length === flat.length ? folded.indexOf(needle) : -1;
        if (at < 0) continue;
        const start = Math.max(0, at - 80);
        return `${start > 0 ? '…' : ''}${clip(flat.slice(start), SNIPPET_MAX - (start > 0 ? 1 : 0))}`;
    }
    const first = texts.find(t => t && t.trim());
    return first ? clip(first.replace(/\s+/g, ' ').trim(), SNIPPET_MAX) : '';
}

const isoOrNull = (d: Date | string | null | undefined): string | null => {
    if (!d) return null;
    const date = d instanceof Date ? d : new Date(d);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

function candidate(needle: string, module: SearchModule, ref: string, title: string, updatedAt: Date | string | null | undefined, others: Array<string | null | undefined> = [], snippetFrom: Array<string | null | undefined> = others): Candidate | null {
    const score = relevance(needle, title, others);
    if (score === 0) return null;
    return { ref, module, title: clip(title, TITLE_MAX), snippet: snippetAround(needle, ...snippetFrom), updatedAt: isoOrNull(updatedAt), score };
}

const byRank = (a: Candidate, b: Candidate): number =>
    b.score - a.score || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');

/** Garde un nombre borné de résultats par module, le meilleur d'abord. */
function finish(found: Array<Candidate | null>, truncatedBySource = false): ModuleOutcome {
    const candidates = found.filter((c): c is Candidate => c !== null).sort(byRank);
    return { candidates: candidates.slice(0, SEARCH_PER_MODULE), truncated: truncatedBySource || candidates.length > SEARCH_PER_MODULE };
}

/** Un refus du service (droit, module coupé) ne dit rien de plus que le statut. */
function skipReason(status: number): SearchSkipped['reason'] {
    return status === 403 || status === 404 ? 'no_access' : 'error';
}

interface Scope { userId: string; orgId: string; needle: string; spaceId?: string; spaceIds: string[]; accessibleSpaces: Set<string>; spacesTruncated: boolean }

// ── Modules ────────────────────────────────────────────────────────────────

interface TaskLike { id: string; title: string; description?: string | null; status?: string; spaceId?: string | null; updatedAt?: Date }
interface TaskCollections { lists?: Array<{ spaceId?: string | null; tasks?: TaskLike[] }>; unlistedTasks?: TaskLike[] }

async function searchTasks(s: Scope): Promise<ModuleRun> {
    const module = await checkTodoModule(s.orgId);
    if (!module.ok) return { skipped: 'module_disabled' };

    const sources: Array<ServiceResult<TaskCollections>> = [];
    // Mes tâches (hors espace précis) : listMyTasks, puis les listes des espaces dont je suis membre.
    if (!s.spaceId) sources.push(await listMyTasks(s.userId, s.orgId, TASK_TAKE + 1));
    for (const id of s.spaceIds) sources.push(await listSpaceTodoLists(s.userId, s.orgId, id, TASK_TAKE + 1));

    let truncated = s.spacesTruncated;
    const seen = new Map<string, TaskLike>();
    const take = (task: TaskLike, listSpaceId?: string | null): void => {
        const space = task.spaceId ?? listSpaceId ?? null;
        // Une liste ou une tâche d'un espace que l'utilisateur a quitté ne ressort pas, même si elle lui reste assignée.
        if (space && !s.accessibleSpaces.has(space)) return;
        if (s.spaceId && space !== s.spaceId) return;
        seen.set(task.id, task);
    };
    for (const src of sources) {
        if (!src.ok) {
            if (s.spaceId) return { skipped: skipReason(src.status) };
            continue;
        }
        const lists = src.data.lists ?? [];
        const unlisted = src.data.unlistedTasks ?? [];
        if (lists.length > TASK_TAKE || unlisted.length > TASK_TAKE) truncated = true;
        for (const list of lists) {
            if (list.tasks && list.tasks.length > TASK_TAKE) truncated = true;
            for (const t of list.tasks ?? []) take(t, list.spaceId);
        }
        for (const t of unlisted) take(t);
    }
    return finish([...seen.values()].map(t => candidate(s.needle, 'tasks', `task:${t.id}`, t.title, t.updatedAt, [t.description], [t.description, t.status])), truncated);
}

async function searchEvents(s: Scope): Promise<ModuleRun> {
    const module = await checkAgendaModule(s.orgId);
    if (!module.ok) return { skipped: 'module_disabled' };
    const now = Date.now();
    const from = new Date(now - EVENT_PAST_DAYS * 86_400_000);
    const to = new Date(now + EVENT_FUTURE_DAYS * 86_400_000);
    const result = await listEvents(s.userId, s.orgId, s.userId, from, to);
    if (!result.ok) return { skipped: skipReason(result.status) };
    // Une occurrence par date : on ne garde que la plus proche d'aujourd'hui pour une série.
    const best = new Map<string, Candidate>();
    for (const o of result.data) {
        const c = candidate(s.needle, 'events', `event:${o.eventId}`, o.title, o.startAt, [o.description, o.location], [o.description, o.location]);
        if (!c) continue;
        const prev = best.get(o.eventId);
        if (!prev || Math.abs(new Date(o.startAt).getTime() - now) < Math.abs(new Date(prev.updatedAt ?? 0).getTime() - now)) best.set(o.eventId, c);
    }
    return finish([...best.values()]);
}

async function searchThreads(s: Scope): Promise<ModuleRun> {
    const found: Array<Candidate | null> = [];
    const lists: Array<ServiceResult<Array<{ id: string; name: string; type: string }>>> = [];
    if (!s.spaceId) lists.push(await listThreads(s.userId, s.orgId));
    for (const id of s.spaceIds) lists.push(await listThreads(s.userId, s.orgId, id));
    for (const r of lists) {
        if (!r.ok) {
            if (s.spaceId) return { skipped: skipReason(r.status) };
            continue;
        }
        for (const t of r.data) found.push(candidate(s.needle, 'threads', `thread:${t.id}`, t.name, null, [], [t.type]));
    }
    return finish(found, s.spacesTruncated);
}

async function searchSpaces(s: Scope): Promise<ModuleRun> {
    const r: ServiceResult<Array<{ id: string; name: string }>> = await listSpaces(s.userId, s.orgId);
    if (!r.ok) return { skipped: skipReason(r.status) };
    return finish(r.data.map(sp => candidate(s.needle, 'spaces', `space:${sp.id}`, sp.name, null)));
}

async function searchMembers(s: Scope): Promise<ModuleRun> {
    const r = await listMembersPage(s.userId, s.orgId, { query: s.needle, limit: SEARCH_PER_MODULE + 1 });
    if (!r.ok) return { skipped: r.status === 403 ? 'no_access' : 'error' };
    const found = r.data.members.map(m => candidate(s.needle, 'members', `member:${m.id}`, m.name || m.pseudo || m.id, null, [m.pseudo], [m.pseudo]));
    return finish(found, r.data.next !== null);
}

async function searchFiles(s: Scope): Promise<ModuleRun> {
    const enabled = await ensureFilesEnabled(s.orgId);
    if (!enabled.ok) return { skipped: 'module_disabled' };
    const found: Array<Candidate | null> = [];
    for (const spaceId of s.spaceIds) {
        // listSpaceFiles applique le droit sur l'espace et les « Aucun accès » posés sur dossiers et fichiers.
        const r = await listSpaceFiles(s.userId, spaceId);
        if (!r.ok) {
            if (s.spaceId) return { skipped: skipReason(r.status) };
            continue;
        }
        const files = r.data.files.filter(f => fold(f.originalName).includes(s.needle)).slice(0, SEARCH_PER_MODULE * 3);
        const folders = r.data.folders.filter(f => fold(f.name).includes(s.needle)).slice(0, SEARCH_PER_MODULE * 3);
        // Contrôle du conteneur réel du fichier (pièce jointe d'un salon privé, d'un MP, d'une tâche) en plus du droit d'espace.
        const [fileOk, folderOk] = await Promise.all([
            Promise.all(files.map(f => canAccessStoredFile(s.userId, f, 'READ'))),
            Promise.all(folders.map(f => canAccessFolder(s.userId, f, 'READ'))),
        ]);
        files.forEach((f, i) => { if (fileOk[i]) found.push(candidate(s.needle, 'files', `file:${f.id}`, f.originalName, f.createdAt, [], [f.mimeType])); });
        folders.forEach((f, i) => { if (folderOk[i]) found.push(candidate(s.needle, 'files', `folder:${f.id}`, f.name, f.createdAt, [], ['Dossier'])); });
    }
    return finish(found, s.spacesTruncated);
}

async function searchReports(s: Scope): Promise<ModuleRun> {
    const r: ServiceResult<Array<{ id: string; name: string; space: { id: string } | null; nextRunAt: Date | null; lastSentAt: Date | null }>> = await listActivityReportsForAgent(s.userId, s.orgId);
    if (!r.ok) return { skipped: skipReason(r.status) };
    return finish(r.data
        .filter(rep => !s.spaceId || rep.space?.id === s.spaceId)
        .map(rep => candidate(s.needle, 'reports', `report:${rep.id}`, rep.name, rep.lastSentAt ?? rep.nextRunAt)));
}

const RUNNERS: Record<Exclude<SearchModule, 'messages'>, (s: Scope) => Promise<ModuleRun>> = {
    tasks: searchTasks, events: searchEvents, threads: searchThreads, spaces: searchSpaces,
    members: searchMembers, files: searchFiles, reports: searchReports,
};

/** Modules qui ne se limitent pas à un espace : ignorés quand `spaceId` est donné. */
const ORG_WIDE: ReadonlySet<SearchModule> = new Set(['events', 'spaces', 'members']);

const MESSAGES_NOTE = "Les messages sont chiffrés de bout en bout : le serveur ne les lit pas. Lance l'outil search_messages avec la même requête pour les retrouver.";

/** Recherche dans les modules demandés de l'org, avec les droits de `userId`. `orgId` doit venir du contexte de la conversation. */
export async function searchEverything(userId: string, orgId: string, input: SearchEverythingInput): Promise<ServiceResult<SearchEverythingResult>> {
    const needle = fold(input.query.trim());
    if (!needle) return fail(400, 'Requête vide.');
    if (!(await getPermission(userId, { orgId }))) return fail(403, "Vous n'êtes pas membre de cette organisation.");
    if (input.spaceId) {
        // L'identifiant vient du modèle : il doit appartenir à l'org de la conversation (audit QI8).
        const inOrg = await ensureSpaceInOrg(orgId, input.spaceId);
        if (!inOrg.ok) return inOrg;
    }
    const limit = Math.min(Math.max(input.limit ?? SEARCH_DEFAULT_RESULTS, 1), SEARCH_MAX_RESULTS);
    const modules = [...new Set(input.modules?.length ? input.modules : SEARCH_MODULES)];

    // Espaces accessibles : listSpaces rend les espaces dont l'utilisateur est membre (tous pour le propriétaire de l'org).
    const spacesResult: ServiceResult<Array<{ id: string }>> = await listSpaces(userId, orgId);
    if (!spacesResult.ok) return fail(spacesResult.status, spacesResult.error);
    const accessibleSpaces = new Set(spacesResult.data.map(sp => sp.id));
    let spaceIds: string[];
    let spacesTruncated = false;
    if (input.spaceId) {
        // Sans accès à cet espace, aucun module par espace ne lit rien (les services refusent aussi).
        spaceIds = [input.spaceId];
    } else {
        spaceIds = spacesResult.data.map(sp => sp.id).slice(0, SEARCH_MAX_SPACES);
        spacesTruncated = spacesResult.data.length > SEARCH_MAX_SPACES;
    }
    const scope: Scope = { userId, orgId, needle, spaceId: input.spaceId, spaceIds, accessibleSpaces, spacesTruncated };

    const skipped: SearchSkipped[] = [];
    const runnable = modules.filter((m): m is Exclude<SearchModule, 'messages'> => {
        if (m === 'messages') return false;
        if (input.spaceId && ORG_WIDE.has(m)) { skipped.push({ module: m, reason: 'not_space_scoped' }); return false; }
        return true;
    });
    const runs = await Promise.all(runnable.map(async (m): Promise<ModuleRun> => {
        try { return await RUNNERS[m](scope); } catch (e) {
            console.error('[searchService]', m, e instanceof Error ? e.message : e);
            return { skipped: 'error' };
        }
    }));

    const all: Candidate[] = [];
    let truncated = false;
    runs.forEach((run, i) => {
        if ('skipped' in run) { skipped.push({ module: runnable[i]!, reason: run.skipped }); return; }
        all.push(...run.candidates);
        if (run.truncated) truncated = true;
    });
    all.sort(byRank);
    if (all.length > limit) truncated = true;
    const hits = all.slice(0, limit).map(({ score: _score, ...hit }) => hit);

    return ok({
        hits, truncated, skipped,
        ...(modules.includes('messages') ? { messages: { delegated: true as const, tool: 'search_messages' as const, note: MESSAGES_NOTE } } : {}),
    });
}

// ── Références de contexte (get_context_item) ───────────────────────────────


/** `kind:id` posée par le dock ou rendue par la recherche. Rien d'autre n'est admis. */
export function resolveRef(ref: string): { kind: ContextKind; id: string } | null {
    const at = ref.indexOf(':');
    if (at < 1) return null;
    const kind = ref.slice(0, at);
    const id = ref.slice(at + 1);
    if (!id || id.length > 100 || !/^[A-Za-z0-9_\-.~@+]+$/.test(id)) return null;
    const known = CONTEXT_KINDS.find(k => k === kind);
    return known ? { kind: known, id } : null;
}

const NOT_FOUND = "Élément introuvable ou inaccessible.";
/** Refus et absence se confondent : un élément auquel on n'a pas droit n'est pas confirmé. */
const hidden = <T>(r: ServiceResult<T>): ServiceResult<T> => (r.ok || r.status >= 500 ? r : fail(404, NOT_FOUND));

const LONG_TEXT = 4000;
const MAX_ITEMS = 20;
const pickNames = (people: Array<{ id: string; name: string }> | undefined) => (people ?? []).slice(0, MAX_ITEMS).map(p => ({ id: p.id, name: p.name }));

/** Relit un élément par sa référence, avec les droits de l'utilisateur et la garde d'org. Projection sans clé, secret ni liste de membres. */
export async function getContextItem(userId: string, orgId: string, ref: string): Promise<ServiceResult<Record<string, unknown>>> {
    const parsed = resolveRef(ref);
    if (!parsed) return fail(400, 'Référence invalide : attendu « type:identifiant » (task, event, thread, space, member, file, folder, report).');
    const { kind, id } = parsed;
    if (!(await getPermission(userId, { orgId }))) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    switch (kind) {
        case 'task': {
            const m = await checkTodoModule(orgId);
            if (!m.ok) return m;
            const r = hidden(await getTask(userId, orgId, id));
            if (!r.ok) return r;
            const t = r.data;
            return ok({
                ref, kind, id, title: t.title, description: clip(t.description ?? '', LONG_TEXT), status: t.status, dueDate: t.dueDate ?? null,
                space: t.space ?? null, assignees: pickNames(t.assignees),
                tags: (t.tags ?? []).slice(0, MAX_ITEMS).map((x: { id: string; name: string }) => ({ id: x.id, name: x.name })),
                subtasks: (t.subtasks ?? []).slice(0, MAX_ITEMS).map((x: { id: string; title: string; status: string }) => ({ id: x.id, title: x.title, status: x.status })),
                attachmentCount: (t.attachments ?? []).length, updatedAt: isoOrNull(t.updatedAt),
            });
        }
        case 'event': {
            const m = await checkAgendaModule(orgId);
            if (!m.ok) return m;
            const r = hidden(await getEvent(userId, orgId, id));
            if (!r.ok) return r;
            const e = r.data;
            return ok({
                ref, kind, id, title: e.title, description: clip(e.description ?? '', LONG_TEXT), location: e.location ?? null,
                startAt: isoOrNull(e.startAt), endAt: isoOrNull(e.endAt), allDay: e.allDay,
                attendeeCount: (e.attendees ?? []).length,
            });
        }
        case 'thread': {
            // Droit d'abord (getThread : membre du salon, salon privé compris), org ensuite : aucun test ne révèle l'existence avant le droit.
            const r = hidden(await getThread(userId, id));
            if (!r.ok) return r;
            const inOrg = await ensureThreadInOrg(orgId, id);
            if (!inOrg.ok) return fail(404, NOT_FOUND);
            const t = r.data;
            return ok({ ref, kind, id, name: t.name, type: t.type, spaceId: t.workspaceId ?? null, isPrivate: t.isPrivate, memberCount: t.membersId?.length ?? 0 });
        }
        case 'space': {
            const r = hidden(await getSpace(userId, id));
            if (!r.ok) return r;
            if (r.data.orgId !== orgId) return fail(404, NOT_FOUND);
            const sp = r.data;
            return ok({
                ref, kind, id, name: sp.name, memberCount: (sp.membersId ?? []).length,
                categories: (sp.categories ?? []).slice(0, 50).map((c: { id: string; name: string }) => ({ id: c.id, name: c.name })),
                threads: (sp.threads ?? []).slice(0, 100).map((t: { id: string; name: string; type: string; isPrivate: boolean }) => ({ id: t.id, name: t.name, type: t.type, isPrivate: t.isPrivate })),
            });
        }
        case 'member': {
            const r = await getMemberProfile(userId, orgId, id);
            if (!r.ok) return fail(r.status === 403 ? 403 : 404, r.status === 403 ? "Vous n'êtes pas membre de cette organisation." : NOT_FOUND);
            return ok({ ref, kind, ...r.data });
        }
        case 'file': {
            const r = hidden(await getMentionFile(userId, orgId, id));
            if (!r.ok) return r;
            const f = r.data;
            return ok({
                ref, kind, id, name: f.originalName, mimeType: f.mimeType, size: f.size, spaceId: f.workspaceId, createdAt: isoOrNull(f.createdAt),
                restricted: f._count.filePermissions > 0,
                note: "Pour lire le contenu d'un fichier texte, utilise read_file.",
            });
        }
        case 'folder': {
            const r = hidden(await getMentionFolder(userId, orgId, id));
            if (!r.ok) return r;
            const f = r.data;
            return ok({ ref, kind, id, name: f.name, spaceId: f.workspaceId, createdAt: isoOrNull(f.createdAt), restricted: f._count.folderPermissions > 0 });
        }
        case 'report': {
            const list: ServiceResult<Array<{ id: string; name: string; enabled: boolean; rhythm: string; nextRunAt: Date | null; lastSentAt: Date | null; space: { id: string; name: string } | null }>> = await listActivityReportsForAgent(userId, orgId);
            const rep = list.ok ? list.data.find(x => x.id === id) : undefined;
            if (!rep) return fail(404, NOT_FOUND);
            return ok({ ref, kind, id, name: rep.name, enabled: rep.enabled, rhythm: rep.rhythm, nextRunAt: isoOrNull(rep.nextRunAt), lastSentAt: isoOrNull(rep.lastSentAt), space: rep.space });
        }
    }
}
