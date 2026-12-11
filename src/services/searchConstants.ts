/**
 * Constantes de la recherche transversale, sans dépendance : `ai/tools/search.ts` les lit au chargement du
 * registre, alors que `searchService.ts` tire tous les services de domaine (cycle d'import sinon).
 */
export const SEARCH_MODULES = ['messages', 'files', 'tasks', 'events', 'threads', 'spaces', 'members', 'reports'] as const;
export type SearchModule = (typeof SEARCH_MODULES)[number];

export const SEARCH_MAX_RESULTS = 30;
export const SEARCH_DEFAULT_RESULTS = 20;

export const CONTEXT_KINDS = ['task', 'event', 'thread', 'space', 'member', 'file', 'folder', 'report'] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];
