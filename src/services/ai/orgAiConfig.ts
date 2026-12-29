import { sanitizeToolPolicy } from './toolPolicyGuard.js';
import { normalizeStoredRuntimePolicy, type StoredOrgRuntimePolicy } from '../aiRuntime/runtimePolicy.js';
import {
    incomingWebSearchKey,
    normalizeOrgWebSearch,
    parseWebSearchKeys,
    type OrgWebSearchEntry,
    type WebSearchKeys,
} from './web/orgWebSearch.js';
import { applySttUpdate, normalizeSttConfig, SttConfigError, type SttConfig } from './transcription/sttConfig.js';

export const AI_PROVIDER_IDS = ['local', 'custom', 'gateway', 'openai', 'gemini', 'mistral', 'anthropic'] as const;
export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];
export type ReasoningEffort = 'low' | 'medium' | 'high';

// Providers dont la boucle d'agent tourne côté serveur (clé API stockée ici, tool-calling natif).
export const SERVER_ORCHESTRATED_PROVIDERS: ReadonlySet<AiProviderId> = new Set(['openai', 'mistral', 'gemini', 'anthropic']);
// Providers qui exigent une clé API stockée côté serveur.
export const KEYED_PROVIDERS: ReadonlySet<AiProviderId> = new Set(['openai', 'mistral', 'gemini', 'anthropic']);

export interface AiProviderEntry {
    enabled: boolean;
    /** Palier `main` (15 §6.3) : le modèle habituel, obligatoire comme avant. */
    modelId?: string;
    /** Palier `light` (facultatif ; absent = `main`). */
    lightModelId?: string;
    /** Palier `strong` (facultatif ; absent = `main`). */
    strongModelId?: string;
    /**
     * Modèles que les membres peuvent choisir (ordre de l'admin). Contient toujours `modelId` (le modèle par défaut)
     * et les paliers. Ancien format sans liste : déduite de `modelId` et des paliers.
     */
    models?: string[];
    endpointUrl?: string;
    gatewayUrl?: string;
    hasApiKey?: boolean;
    /** Consentement de l'admin au traitement des données par ce fournisseur cloud externe (case « J'accepte… »). */
    acceptedCloud?: boolean;
}

/** Types de fournisseur qu'un membre peut ajouter lui-même (15 §12.2) : jamais `local`, qui n'a rien à ajouter. */
export const PERSONAL_PROVIDER_KINDS = ['openai', 'mistral', 'gemini', 'anthropic', 'custom', 'gateway'] as const;
export type PersonalProviderKind = (typeof PERSONAL_PROVIDER_KINDS)[number];
export const isPersonalProviderKind = (v: unknown): v is PersonalProviderKind =>
    typeof v === 'string' && (PERSONAL_PROVIDER_KINDS as readonly string[]).includes(v);

/** `aiConfig.personalProviders` : types permis par l'admin ; absent = tous (15 §12.2). */
export interface PersonalProvidersConfig {
    allowedKinds?: PersonalProviderKind[];
}

export interface NormalizedAiConfig {
    defaultProvider: AiProviderId;
    reasoningEffort: ReasoningEffort;
    providers: Partial<Record<AiProviderId, AiProviderEntry>>;
    /** Politique du mode runtime (synco_ai_runtime/docs/plan/07 §6), forme de runtimePolicy.ts ; absente = désactivé. */
    runtime?: StoredOrgRuntimePolicy;
    /** Fournisseurs personnels (15 §12.2) ; absent = tous les types. Conservé comme `runtime`. */
    personalProviders?: PersonalProvidersConfig;
    /** Service de recherche web de l'org (`web/orgWebSearch.ts`) ; absent = service par défaut de Synco. */
    webSearch?: OrgWebSearchEntry;
    /** Fournisseurs de transcription (`transcription/sttConfig.ts`) ; absent = Whisper local en « Automatique ». */
    transcription?: SttConfig;
}

export type ProviderKeys = Partial<Record<AiProviderId, string>>;

const MAX_FIELD = 512;
/** Nombre de modèles autorisés par fournisseur. */
export const MAX_MODELS = 50;
const MODEL_ID = /^[^\s\u0000-\u001f]{1,200}$/;
const MAX_KEY = 4096;

export const isProviderId = (v: unknown): v is AiProviderId =>
    typeof v === 'string' && (AI_PROVIDER_IDS as readonly string[]).includes(v);

export const isReasoningEffort = (v: unknown): v is ReasoningEffort =>
    v === 'low' || v === 'medium' || v === 'high';

export class AiConfigError extends Error {
    constructor(message: string, readonly code?: string) {
        super(message);
    }
}

/**
 * Le client envoie à la passerelle le jeton Keycloak de l'utilisateur et la clé de session IA :
 * l'URL ne doit donc pointer que vers une origine de confiance (audit FC5). HTTPS obligatoire,
 * ni identifiants, ni query, ni fragment ; si AI_GATEWAY_ALLOWED_ORIGINS (liste séparée par des
 * virgules) est définie, l'origine doit y figurer. Renvoie l'URL canonique, ou null.
 */
export function canonicalGatewayUrl(raw: string): string | null {
    let u: URL;
    try { u = new URL(raw); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
    const allowed = (process.env.AI_GATEWAY_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(u.origin)) return null;
    const canonical = u.origin + u.pathname.replace(/\/$/, '');
    // Revendication `gw` des tickets sgt1 : ≤ 255 caractères (02 §4) ; refusée dès la configuration.
    return canonical.length <= 255 ? canonical : null;
}

const str = (v: unknown, max = MAX_FIELD): string | undefined =>
    typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined;

/** Liste de modèles lue tolérante : chaînes valides, sans doublon, bornée ; absente ou illisible = []. */
export const cleanModelList = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const m of raw) {
        if (typeof m !== 'string') continue;
        const id = m.trim();
        if (MODEL_ID.test(id) && !out.includes(id)) out.push(id);
        if (out.length >= MAX_MODELS) break;
    }
    return out;
};

export const cleanEntry = (raw: any): AiProviderEntry => {
    const entry: AiProviderEntry = { enabled: raw?.enabled === true };
    const listed = cleanModelList(raw?.models);
    // Sans modèle par défaut explicite, le premier de la liste en tient lieu.
    const modelId = str(raw?.modelId) ?? listed[0];
    const endpointUrl = str(raw?.endpointUrl);
    const rawGateway = str(raw?.gatewayUrl);
    const gatewayUrl = rawGateway && (canonicalGatewayUrl(rawGateway) ?? undefined);
    const lightModelId = str(raw?.lightModelId);
    const strongModelId = str(raw?.strongModelId);
    if (modelId) entry.modelId = modelId;
    if (lightModelId) entry.lightModelId = lightModelId;
    if (strongModelId) entry.strongModelId = strongModelId;
    // Le défaut et les paliers sont toujours autorisés : ajoutés à la liste s'ils n'y sont pas.
    const models = [...listed];
    for (const m of [modelId, lightModelId, strongModelId]) if (m && !models.includes(m)) models.push(m);
    if (models.length) entry.models = models;
    if (endpointUrl) entry.endpointUrl = endpointUrl;
    if (gatewayUrl) entry.gatewayUrl = gatewayUrl;
    if (raw?.acceptedCloud === true) entry.acceptedCloud = true;
    return entry;
};

const pickDefault = (providers: NormalizedAiConfig['providers'], wanted: unknown): AiProviderId => {
    if (isProviderId(wanted) && providers[wanted]?.enabled) return wanted;
    return AI_PROVIDER_IDS.find(id => providers[id]?.enabled) ?? 'local';
};

/**
 * Lecture tolérante de `personalProviders` : types inconnus ignorés ; objet absent = pas de restriction ;
 * `allowedKinds` PRÉSENT mais illisible (pas un tableau) = aucun type (jamais « tout permis » sur une valeur corrompue).
 */
export function normalizePersonalProviders(raw: unknown): PersonalProvidersConfig | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const kinds = (raw as { allowedKinds?: unknown }).allowedKinds;
    if (kinds === undefined) return undefined;
    if (!Array.isArray(kinds)) return { allowedKinds: [] };
    const allowedKinds = [...new Set(kinds.filter(isPersonalProviderKind))];
    return { allowedKinds };
}

/** Types qu'un membre peut ajouter dans cette org (absent = tous). */
export const allowedPersonalKinds = (cfg: NormalizedAiConfig): readonly PersonalProviderKind[] =>
    cfg.personalProviders?.allowedKinds ?? PERSONAL_PROVIDER_KINDS;

export type ModelTier = 'light' | 'main' | 'strong';

/** Modèles des trois paliers d'une entrée : `light` et `strong` absents valent `main` (15 §6.3). */
export function tierModels(entry: Pick<AiProviderEntry, 'modelId' | 'lightModelId' | 'strongModelId'> | undefined): Record<ModelTier, string | undefined> {
    const main = entry?.modelId;
    return { light: entry?.lightModelId ?? main, main, strong: entry?.strongModelId ?? main };
}

/** Ensemble des modèles autorisés d'une entrée (dédoublonné), jamais un nom hors liste de l'admin. */
export const allowedModelIds = (entry: AiProviderEntry | undefined): string[] => {
    const t = tierModels(entry);
    return [...new Set([...(entry?.models ?? []), t.main, t.light, t.strong].filter((m): m is string => !!m))];
};

/**
 * Modèle d'une requête : celui demandé par le membre s'il est dans la liste autorisée, sinon le défaut.
 * Un modèle demandé hors liste → null (refus) : jamais un nom choisi par le client hors de ce que l'admin a permis.
 */
export function resolveModel(entry: AiProviderEntry | undefined, requested?: unknown): string | null {
    if (requested === undefined || requested === null || requested === '') return entry?.modelId ?? null;
    if (typeof requested !== 'string') return null;
    return allowedModelIds(entry).includes(requested) ? requested : null;
}

/** true si la config stockée est encore au format historique (un seul provider, une seule clé). */
export const isLegacyAiConfig = (raw: any): boolean =>
    !raw || typeof raw !== 'object' || typeof raw.providers !== 'object' || raw.providers === null;

/**
 * Accepte les deux formats : v2 (`providers` + `defaultProvider`) et l'historique
 * (`provider` + champs à plat). `hasApiKey` n'est jamais repris de l'entrée : il est
 * recalculé côté serveur à partir des clés réellement stockées (cf. withKeyFlags).
 */
export function normalizeAiConfig(raw: any): NormalizedAiConfig {
    const reasoningEffort: ReasoningEffort = isReasoningEffort(raw?.reasoningEffort) ? raw.reasoningEffort : 'medium';
    // La sous-clé `runtime` (L02) est conservée quel que soit le format, sinon elle serait perdue
    // au premier enregistrement de la config.
    const runtime = normalizeStoredRuntimePolicy(raw?.runtime);
    const personalProviders = normalizePersonalProviders(raw?.personalProviders);
    const webSearch = normalizeOrgWebSearch(raw?.webSearch);
    const transcription = raw?.transcription && typeof raw.transcription === 'object' ? normalizeSttConfig(raw.transcription) : undefined;
    const withRuntime = (cfg: NormalizedAiConfig): NormalizedAiConfig => ({
        ...cfg,
        ...(runtime && { runtime }),
        ...(personalProviders && { personalProviders }),
        ...(webSearch && { webSearch }),
        ...(transcription && { transcription }),
    });

    if (isLegacyAiConfig(raw)) {
        const provider: AiProviderId = isProviderId(raw?.provider) ? raw.provider : 'local';
        return withRuntime({
            defaultProvider: provider,
            reasoningEffort,
            providers: { [provider]: { ...cleanEntry({ ...raw, enabled: true }), enabled: true } },
        });
    }

    const providers: NormalizedAiConfig['providers'] = {};
    for (const id of AI_PROVIDER_IDS) {
        if (raw.providers[id] && typeof raw.providers[id] === 'object') providers[id] = cleanEntry(raw.providers[id]);
    }
    return withRuntime({ defaultProvider: pickDefault(providers, raw.defaultProvider), reasoningEffort, providers });
}

/** Clés API présentes dans un payload entrant (v2 ou historique). null = suppression explicite. */
export function extractIncomingKeys(raw: any): Partial<Record<AiProviderId, string | null>> {
    const out: Partial<Record<AiProviderId, string | null>> = {};
    const take = (id: AiProviderId, v: unknown) => {
        if (v === null) out[id] = null;
        else if (typeof v === 'string' && v !== '') out[id] = v.slice(0, MAX_KEY);
    };
    if (isLegacyAiConfig(raw)) {
        if (isProviderId(raw?.provider)) take(raw.provider, raw.apiKey);
        return out;
    }
    for (const id of AI_PROVIDER_IDS) take(id, raw.providers[id]?.apiKey);
    return out;
}

export const parseProviderKeys = (json: string | null | undefined): ProviderKeys => {
    if (!json) return {};
    try {
        const parsed = JSON.parse(json);
        const keys: ProviderKeys = {};
        for (const id of AI_PROVIDER_IDS) if (typeof parsed?.[id] === 'string' && parsed[id]) keys[id] = parsed[id];
        return keys;
    } catch {
        return {};
    }
};

/**
 * Clé du provider demandé. Tant que la config stockée est au format historique, la clé unique
 * `aiApiKey` appartient à son provider ; ensuite elle a été migrée dans `aiProviderKeys`.
 */
export function getProviderApiKey(
    stored: { activeModulesAiConfig: any; aiApiKey?: string | null; aiProviderKeys?: string | null },
    provider: AiProviderId,
): string | undefined {
    const keys = parseProviderKeys(stored.aiProviderKeys);
    if (keys[provider]) return keys[provider];
    if (isLegacyAiConfig(stored.activeModulesAiConfig) && stored.aiApiKey) {
        const legacy = normalizeAiConfig(stored.activeModulesAiConfig).defaultProvider;
        if (legacy === provider) return stored.aiApiKey;
    }
    return undefined;
}

export interface AiConfigUpdate {
    /** Configuration normalisée écrite : sert à effacer les accords `always` devenus caducs (PC151), dans la même transaction. */
    normalized: NormalizedAiConfig;
    /** Valeur à écrire dans activeModules.aiConfig (v2 + champs à plat du provider par défaut). */
    storedConfig: Record<string, unknown>;
    /** Nouveau contenu de aiProviderKeys (JSON chiffré par prisma-field-encryption). */
    providerKeysJson: string | null;
    /** Nouveau contenu de webSearchKeys (JSON chiffré, une clé par service de recherche). */
    webSearchKeysJson: string | null;
    /** Nouveau contenu de transcriptionKeys (JSON chiffré, une clé par fournisseur de transcription cloud). */
    transcriptionKeysJson: string | null;
}

/** Ajoute les champs à plat du provider par défaut : les anciens clients lisent encore `provider`/`modelId`. */
const toStored = (cfg: NormalizedAiConfig, keys: ProviderKeys, webKeys: WebSearchKeys = {}): Record<string, unknown> => {
    const providers: Record<string, AiProviderEntry> = {};
    for (const id of AI_PROVIDER_IDS) {
        const e = cfg.providers[id];
        if (e) providers[id] = { ...e, hasApiKey: !!keys[id] };
    }
    const def = providers[cfg.defaultProvider];
    return {
        defaultProvider: cfg.defaultProvider,
        reasoningEffort: cfg.reasoningEffort,
        providers,
        provider: cfg.defaultProvider,
        ...(def?.modelId && { modelId: def.modelId }),
        ...(def?.endpointUrl && { endpointUrl: def.endpointUrl }),
        ...(def?.gatewayUrl && { gatewayUrl: def.gatewayUrl }),
        hasApiKey: !!keys[cfg.defaultProvider],
        ...(cfg.runtime && { runtime: cfg.runtime }),
        ...(cfg.personalProviders && { personalProviders: cfg.personalProviders }),
        ...(cfg.webSearch && { webSearch: { provider: cfg.webSearch.provider, hasApiKey: !!webKeys[cfg.webSearch.provider] } }),
        ...(cfg.transcription && { transcription: cfg.transcription }),
    };
};

/** Fusionne un payload entrant avec l'état stocké : normalise, migre l'ancienne clé unique, applique les clés. */
export function applyAiConfigUpdate(
    incoming: any,
    current: {
        activeModulesAiConfig: any; aiApiKey?: string | null; aiProviderKeys?: string | null; webSearchKeys?: string | null;
        transcriptionKeys?: string | null;
    },
): AiConfigUpdate {
    for (const entry of [incoming, ...Object.values(incoming?.providers ?? {})] as any[]) {
        const g = str(entry?.gatewayUrl);
        if (g && !canonicalGatewayUrl(g)) throw new AiConfigError("URL de passerelle IA refusée (HTTPS requis, origine autorisée, sans identifiants ni paramètres).");
    }
    let cfg = normalizeAiConfig(incoming);
    // L'org peut durcir un outil mais pas assouplir un outil sensible en `auto` (PC42, PC86, 12 §4.1) ; un nom
    // inconnu en `auto` est retiré plutôt que de refuser toute la requête.
    if (cfg.runtime) {
        const checked = sanitizeToolPolicy(cfg.runtime.toolPolicy);
        if (checked.sensitiveAuto.length > 0) {
            throw new AiConfigError(
                `Politique « auto » refusée pour un outil sensible : ${checked.sensitiveAuto.slice(0, 5).join(', ')}. Choisissez « ask » ou « deny ».`,
                'tool_policy_sensitive_auto',
            );
        }
        cfg = { ...cfg, runtime: { ...cfg.runtime, toolPolicy: checked.policy } };
    }
    const keys = parseProviderKeys(current.aiProviderKeys);

    // Un client qui ne connaît pas encore le mode runtime renvoie aiConfig sans `runtime` : on garde
    // la politique stockée. Seul `runtime: null` explicite la supprime (mode runtime désactivé).
    if (incoming?.runtime === undefined && !cfg.runtime) {
        const storedRuntime = normalizeStoredRuntimePolicy(current.activeModulesAiConfig?.runtime);
        if (storedRuntime) cfg = { ...cfg, runtime: storedRuntime };
    }

    // Même règle pour `personalProviders` (15 §12.2) : un client ancien qui renvoie aiConfig sans le champ ne
    // l'efface pas ; seul `personalProviders: null` explicite le retire.
    if (incoming?.personalProviders === undefined && !cfg.personalProviders) {
        const stored = normalizePersonalProviders(current.activeModulesAiConfig?.personalProviders);
        if (stored) cfg = { ...cfg, personalProviders: stored };
    }

    if (isLegacyAiConfig(current.activeModulesAiConfig) && current.aiApiKey) {
        const legacy = normalizeAiConfig(current.activeModulesAiConfig).defaultProvider;
        if (!keys[legacy]) keys[legacy] = current.aiApiKey;
    }

    for (const [id, value] of Object.entries(extractIncomingKeys(incoming)) as [AiProviderId, string | null][]) {
        if (value === null) delete keys[id];
        else keys[id] = value;
    }
    // Une clé de provider désactivé est conservée (réactivation sans ressaisie) ; elle reste inutilisable
    // tant que le provider n'est pas activé (resolveProvider). Seul `apiKey: null` la supprime.
    // Les providers absents du payload gardent aussi leur clé.

    // Recherche web de l'org : même règle de conservation (`webSearch` absent = inchangé). `webSearch: null` retire le
    // service ET toutes ses clés (l'org revient au service par défaut de Synco).
    const webKeys = parseWebSearchKeys(current.webSearchKeys);
    if (incoming?.webSearch === null) {
        for (const id of Object.keys(webKeys)) delete webKeys[id as keyof WebSearchKeys];
    } else if (incoming?.webSearch === undefined) {
        const stored = normalizeOrgWebSearch(current.activeModulesAiConfig?.webSearch);
        if (stored) cfg = { ...cfg, webSearch: stored };
    } else {
        if (incoming.webSearch?.provider !== undefined && !cfg.webSearch) {
            throw new AiConfigError('Service de recherche web inconnu.', 'web_search_provider');
        }
        const key = incomingWebSearchKey(incoming.webSearch);
        if (key instanceof Error) throw new AiConfigError('Clé du service de recherche web invalide.', 'web_search_key_invalid');
        if (cfg.webSearch && key === null) delete webKeys[cfg.webSearch.provider];
        else if (cfg.webSearch && key) webKeys[cfg.webSearch.provider] = key;
    }
    if (cfg.webSearch && !webKeys[cfg.webSearch.provider]) {
        throw new AiConfigError('Une clé API est obligatoire pour ce service de recherche web.', 'web_search_key_required');
    }

    // Transcription : `transcription` absent = inchangée (ancien client) ; `null` = config par défaut et clés effacées.
    let stt: ReturnType<typeof applySttUpdate>;
    try {
        stt = applySttUpdate(incoming?.transcription, current.activeModulesAiConfig?.transcription, current.transcriptionKeys);
    } catch (e) {
        if (e instanceof SttConfigError) throw new AiConfigError(e.message, e.code);
        throw e;
    }
    const { transcription: _dropped, ...withoutStt } = cfg;
    cfg = stt.config ? { ...withoutStt, transcription: stt.config } : withoutStt;

    return {
        normalized: cfg,
        storedConfig: toStored(cfg, keys, webKeys),
        providerKeysJson: Object.keys(keys).length ? JSON.stringify(keys) : null,
        webSearchKeysJson: Object.keys(webKeys).length ? JSON.stringify(webKeys) : null,
        transcriptionKeysJson: stt.keysJson,
    };
}

export type ResolvedProvider =
    | { ok: true; provider: AiProviderId; entry: AiProviderEntry; reasoningEffort: ReasoningEffort }
    | { ok: false; status: number; error: string };

/** Choisit le provider d'une requête : celui demandé par l'utilisateur s'il est activé, sinon le défaut de l'org. */
export function resolveProvider(rawConfig: any, requestedProvider?: unknown, requestedEffort?: unknown): ResolvedProvider {
    const cfg = normalizeAiConfig(rawConfig);
    let provider = cfg.defaultProvider;
    if (requestedProvider !== undefined && requestedProvider !== null && requestedProvider !== '') {
        if (!isProviderId(requestedProvider)) return { ok: false, status: 400, error: 'Fournisseur IA inconnu.' };
        provider = requestedProvider;
    }
    const entry = cfg.providers[provider];
    if (!entry?.enabled) {
        return { ok: false, status: 400, error: "Ce fournisseur IA n'est pas activé pour cette organisation." };
    }
    return {
        ok: true,
        provider,
        entry,
        reasoningEffort: isReasoningEffort(requestedEffort) ? requestedEffort : cfg.reasoningEffort,
    };
}
