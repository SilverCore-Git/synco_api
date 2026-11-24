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
    /** Étiquette `source` de l'enveloppe `<untrusted>` : le résultat contient du texte écrit par un autre que
     *  l'utilisateur (message, fichier, ticket, page web) et est donné au modèle comme une donnée (L14 §7.4). */
    untrusted?: string;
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

type ToolMetaKey = 'domain' | 'risk' | 'defaultPolicy' | 'keywords' | 'core' | 'runtime';

/**
 * Spécification d'outil telle que la consomment le runtime et les tests : les champs du catalogue y
 * sont facultatifs (un outil sans `risk` retombe sur la règle historique `mutating` → `ask`).
 * Les domaines, eux, déclarent toujours des `ToolSpec` complets.
 */
export type RuntimeToolSpec = Omit<ToolSpec, ToolMetaKey> & Partial<Pick<ToolSpec, ToolMetaKey>>;

/** Noms d'outils retirés du manifeste et de `find_tools` (exclusions EX-1 à EX-18, PC87). */
export const EXCLUDED_TOOL_NAMES: readonly string[] = [
    // EX-1 clés et cérémonies E2EE
    'init_e2ee', 'reset_e2ee', 'set_pin', 'get_space_key', 'share_thread_key', 'request_thread_key', 'distribute_keys', 'bootstrap_thread_e2ee',
    // EX-2 compte
    'update_account', 'change_password', 'delete_account', 'update_user_preferences',
    // EX-3 appareils et jetons push
    'register_push_device', 'remove_push_device',
    // EX-4 Synco AI lui-même
    'pair_runtime', 'revoke_runtime', 'set_autonomous_mode', 'create_delegation', 'list_ai_conversations', 'read_ai_conversation',
    'rename_ai_conversation', 'delete_ai_conversation', 'update_ai_policy',
    // EX-5 configuration de l'org
    'update_org_config',
    // EX-6 créer ou supprimer une org
    'create_org', 'delete_org',
    // EX-7 rôles de plateforme
    'ban_user', 'take_support_ticket', 'transfer_support_ticket', 'add_internal_note',
    // EX-8 secret de webhook
    'regenerate_webhook_secret', 'get_webhook_secret',
    // EX-9 jeton ICS
    'get_ics_token', 'regenerate_ics_token', 'delete_ics_token',
    // EX-10 Google Agenda (OAuth)
    'connect_google_calendar',
    // EX-11 fichier ICS
    'import_ics_file',
    // EX-12 rejoindre par code
    'join_thread_by_code', 'join_org_by_code',
    // EX-13 MP par le runtime
    'runtime_read_dm', 'runtime_send_dm',
    // EX-14 aperçu de lien
    'link_preview',
    // EX-15 fichier binaire
    'upload_file',
    // EX-16 téléchargement local
    'download_file',
    // EX-17 messages de support
    'edit_support_message', 'delete_support_message', 'react_support_ticket',
    // EX-18 appels et vocal
    'start_call', 'join_call', 'mute_participant', 'disconnect_participant',
];

const EXCLUDED = new Set(EXCLUDED_TOOL_NAMES);
export const isExcludedTool = (name: string): boolean => EXCLUDED.has(name);
