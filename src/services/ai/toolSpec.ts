import type { ZodTypeAny } from 'zod';
import type { ServiceResult } from './serviceResult.js';

/** Domaines du catalogue (L14 §1.5). Un fichier `tools/<domaine>.ts` par domaine. */
export const TOOL_DOMAINS = [
    'tasks', 'agenda', 'spaces', 'threads', 'messages', 'files', 'members',
    'notifications', 'reports', 'support', 'search', 'web', 'agent',
] as const;
export type ToolDomain = (typeof TOOL_DOMAINS)[number];

/** Niveau de risque (L14 §1.2). */
export type ToolRisk = 'R0' | 'R1' | 'R2' | 'R2p' | 'R3' | 'R4' | 'RP';

/** `interactive` : ni auto-exécuté ni confirmé, l'interface affiche un widget dédié. */
export type ToolDefaultPolicy = 'auto' | 'ask' | 'interactive';

export type ToolCategory = 'server' | 'client';

/** `device_only` : l'outil ne s'exécute pas dans le worker du runtime (remplace `UNAVAILABLE_IN_RUNTIME`). */
export type ToolRuntime = 'yes' | 'device_only';

/** Régime d'exécution d'une conversation (`client` : navigateur ; `server` : API ; `runtime` : runtime de l'org). */
export type ToolRegime = 'client' | 'server' | 'runtime';

export interface ToolExecutionContext {
    orgId: string;
    userId: string;
    args: any;
    /** Appel venu du runtime : les outils `device_only` n'y existent pas (utilisé par `find_tools`). */
    runtime?: boolean;
    /** Outils que la politique de l'org refuse (`deny`), quand l'appelant les connaît déjà. */
    denied?: ReadonlySet<string>;
}

/** Outil absent du manifeste servi au runtime : `device_only` (hors outils interactifs, que le worker gère). */
export const isHiddenFromRuntime = (spec: { runtime?: string; interactive?: boolean }): boolean =>
    spec.runtime === 'device_only' && !spec.interactive;

export interface ToolSpec {
    name: string;
    description: string;
    parameters: ZodTypeAny;
    /** 'server': exécuté par le backend pour les providers pilotés serveur (OpenAI/Mistral/Gemini).
     *  'client': toujours exécuté par le frontend (contenu E2EE réel ou cérémonie de clé), quel que soit le provider. */
    category: ToolCategory;
    /** false: auto-exécuté, rendu comme carte repliée. true: nécessite une confirmation Accept/Refuse
     *  (sauf si `defaultPolicy` vaut `auto`, cas des gestes personnels R2p). */
    mutating: boolean;
    /** true: ni auto-exec ni accept/refuse — l'UI affiche un widget dédié (ex: upload d'image). */
    interactive?: boolean;
    /** Domaine du catalogue : sert au manifeste (`?domain=`) et à `find_tools`. */
    domain: ToolDomain;
    /** Niveau de risque ; `sensitive` en découle (R3, R4, RP). */
    risk: ToolRisk;
    /** Politique par défaut quand l'org n'a rien configuré pour cet outil. */
    defaultPolicy: ToolDefaultPolicy;
    /** Mots-clés (français et anglais) de la recherche de `find_tools`. */
    keywords: string[];
    /** Outil du noyau, toujours chargé (L14 §6.2). */
    core: boolean;
    /** Exécutable par le worker du runtime, ou seulement par l'appareil. */
    runtime: ToolRuntime;
    /** Le résultat contient du texte écrit par un autre que l'utilisateur (tâches, messages, noms…). Obligatoire :
     *  le déclarer force le choix, et `untrusted` doit alors être renseigné (contrôle au chargement du registre). */
    thirdPartyText: boolean;
    /** Exception explicite (12 §4.1 règle 4) : outil sensible mais `auto`, garde ailleurs. Liste fermée
     *  (`SENSITIVE_AUTO_ALLOWED_TOOLS`) : `web_search` et `web_fetch` seulement. */
    sensitiveAutoAllowed?: boolean;
    /** Étiquette `source` de l'enveloppe `<untrusted>` : le résultat contient du texte écrit par un autre que
     *  l'utilisateur (message, fichier, ticket, page web) et est donné au modèle comme une donnée (L14 §7.4). */
    untrusted?: string;
    /** Outil non mutant au sens du plan (`auto` interne, jamais proposé ni confirmé) mais qui PEUT modifier l'org par
     *  ce qu'il lance (15 §2.2, `spawn_subagent`) : écriture anticipée `executing` et reprise comme un outil mutant
     *  (`unknown_outcome`, jamais relancé, 08 §5). Absent = faux. */
    mayMutate?: boolean;
    /** Régimes où l'outil existe ; absent = tous (sauf le domaine `web`, propre au runtime). `['runtime']` : absent du
     *  manifeste de l'app, du régime `server` et de `find_tools` hors runtime (15 §2.8, PC133). */
    regimes?: readonly ToolRegime[];
    /**
     * Ce que le MODÈLE reçoit du résultat, s'il en faut moins que ce qu'affiche l'app : le résultat complet reste
     * enregistré et montré à l'utilisateur ; seule cette vue part au fournisseur (`toolResultForModel`). Absent :
     * le résultat, allégé par les règles générales (images, binaire, taille).
     */
    modelView?: (result: any) => unknown;
    /** Uniquement pour category:'server'. */
    execute?: (ctx: ToolExecutionContext) => Promise<ServiceResult<any>>;
}

/** Sensible = R3, R4 ou RP : non précoché, jamais `auto` (PC42, PC86). */
export function isSensitiveRisk(risk: ToolRisk): boolean {
    return risk === 'R3' || risk === 'R4' || risk === 'RP';
}

export function isSensitiveTool(spec: Pick<ToolSpec, 'risk'>): boolean {
    return isSensitiveRisk(spec.risk);
}

type ToolMetaKey = 'domain' | 'risk' | 'defaultPolicy' | 'keywords' | 'core' | 'runtime' | 'thirdPartyText';

/**
 * Spécification d'outil telle que la consomment le runtime et les tests : les champs du catalogue y
 * sont facultatifs (un outil sans `risk` retombe sur la règle historique `mutating` → `ask`).
 * Les domaines, eux, déclarent toujours des `ToolSpec` complets.
 */
export type RuntimeToolSpec = Omit<ToolSpec, ToolMetaKey> & Partial<Pick<ToolSpec, ToolMetaKey>>;

/**
 * Noms d'outils retirés du manifeste et de `find_tools` (exclusions EX-1 à EX-18, PC87).
 *
 * Vide à dessein : le catalogue L14 (§2 à §4) ne nomme aucun outil pour ces 18 exclusions, ce sont des
 * routes ou des gestes (clés E2EE, compte, webhooks, ICS…) qui n'ont pas d'outil. Un outil exclu est donc
 * absent du registre par construction. Si un lot ajoute un jour un outil exclu par erreur, le nommer ici
 * suffit à le retirer du manifeste et de `find_tools`, et `registryProblems` fait échouer le chargement.
 */
export const EXCLUDED_TOOL_NAMES: readonly string[] = [];

export const isExcludedTool = (name: string, excluded: readonly string[] = EXCLUDED_TOOL_NAMES): boolean => excluded.includes(name);

/** Outils du domaine MP (EX-13) : jamais exécutés par le runtime, `runtime: 'device_only'` obligatoire. */
export const isDmToolName = (name: string): boolean => /(^|_)dms?($|_)/.test(name);

/** Seuls outils sensibles admis en `auto` (12 §4.1 règle 4) : liste fermée, pas déduite du nom d'un autre outil. */
export const SENSITIVE_AUTO_ALLOWED_TOOLS: readonly string[] = ['web_search', 'web_fetch'];

/** Un outil qui ne s'exécute jamais sans confirmation : sensible, hors exception explicite (12 §4.1). */
export function requiresConfirmation(spec: Partial<Pick<ToolSpec, 'risk' | 'sensitiveAutoAllowed'>>): boolean {
    return spec.risk !== undefined && isSensitiveRisk(spec.risk) && spec.sensitiveAutoAllowed !== true;
}

/**
 * Décision pure « exécuter directement ou demander » d'un outil `server` (boucle de tours) : jamais sans
 * confirmation pour un outil mutant sensible hors exception explicite, même si `defaultPolicy` vaut `auto`.
 */
export function shouldAutoExecute(spec: Pick<ToolSpec, 'mutating' | 'defaultPolicy' | 'risk' | 'sensitiveAutoAllowed'>): boolean {
    return !spec.mutating || (spec.defaultPolicy === 'auto' && !requiresConfirmation(spec));
}
