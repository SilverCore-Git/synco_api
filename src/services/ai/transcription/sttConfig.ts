import { canonicalGatewayUrl } from '../orgAiConfig.js';

/**
 * Fournisseurs de transcription de l'org (synco_app `vibe/features/TRANSCRIPTION_PROVIDERS_FEATURE.md` §3), miroir de
 * synco_app `src/services/transcription/sttProviders.ts` : même normalisation des deux côtés.
 *
 * - Config lisible par les membres : `activeModules.aiConfig.transcription` (jamais de clé, `hasApiKey` recalculé ici).
 * - Clés cloud : colonne chiffrée `Organization.transcriptionKeys`, JSON `{ "<fournisseur>": "<clé>" }`.
 * - Les fournisseurs cloud ont une URL FIXE (`STT_CLOUD_BASE_URLS`) : l'API n'appelle jamais une adresse choisie par
 *   l'org (SSRF). `custom` et `gateway` sont appelés par le navigateur, jamais par l'API.
 */

export const STT_PROVIDER_IDS = ['local', 'custom', 'gateway', 'mistral', 'scaleway', 'ovhcloud', 'openai', 'gemini'] as const;
export type SttProviderId = (typeof STT_PROVIDER_IDS)[number];
/** Européens d'abord ; OpenAI et Gemini (hors UE) sont permis comme pour Synco AI, avec un avertissement côté app. */
export const STT_CLOUD_PROVIDER_IDS = ['mistral', 'scaleway', 'ovhcloud', 'openai', 'gemini'] as const;
export type SttCloudProviderId = (typeof STT_CLOUD_PROVIDER_IDS)[number];
export const LOCAL_STT_MODEL_IDS = ['whisper-tiny', 'whisper-base', 'whisper-small', 'whisper-large-v3-turbo'] as const;
export const AUTO_MODEL = 'auto';

export const isSttProviderId = (v: unknown): v is SttProviderId =>
    typeof v === 'string' && (STT_PROVIDER_IDS as readonly string[]).includes(v);
export const isSttCloudProvider = (v: unknown): v is SttCloudProviderId =>
    typeof v === 'string' && (STT_CLOUD_PROVIDER_IDS as readonly string[]).includes(v);
const isLocalModelId = (v: unknown): boolean => typeof v === 'string' && (LOCAL_STT_MODEL_IDS as readonly string[]).includes(v);

/**
 * Point d'entrée de chaque fournisseur cloud, vérifié le 2026-12-24 : `/audio/transcriptions` (compatible OpenAI),
 * sauf Gemini, qui n'a pas cette route et transcrit par `/chat/completions` avec l'audio en `input_audio`.
 */
export const STT_CLOUD_ENDPOINTS: Record<SttCloudProviderId, string> = {
    mistral: 'https://api.mistral.ai/v1/audio/transcriptions',
    scaleway: 'https://api.scaleway.ai/v1/audio/transcriptions',
    ovhcloud: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/audio/transcriptions',
    openai: 'https://api.openai.com/v1/audio/transcriptions',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
};

/** Forme de l'appel : route de transcription, ou modèle de chat à qui l'on demande la transcription de l'audio. */
export const STT_CLOUD_STYLE: Record<SttCloudProviderId, 'transcriptions' | 'chat-audio'> = {
    mistral: 'transcriptions', scaleway: 'transcriptions', ovhcloud: 'transcriptions', openai: 'transcriptions', gemini: 'chat-audio',
};

export type SttUsage = 'calls' | 'voiceNotes';

export interface SttProviderEntry {
    enabled: boolean;
    modelId?: string;
    models?: string[];
    endpointUrl?: string;
    gatewayUrl?: string;
    hasApiKey?: boolean;
    acceptedCloud?: boolean;
    uses: { calls: boolean; voiceNotes: boolean };
}

export interface SttConfig {
    defaultProvider: SttProviderId;
    providers: Partial<Record<SttProviderId, SttProviderEntry>>;
    allowMemberChoice: boolean;
}

export type SttKeys = Partial<Record<SttCloudProviderId, string>>;

export const MAX_STT_MODELS = 20;
const MODEL_ID = /^[^\s\u0000-\u001f]{1,200}$/;
const MAX_KEY = 4096;
const MAX_URL = 512;

export class SttConfigError extends Error {
    constructor(message: string, readonly code: string) {
        super(message);
    }
}

/** Usages permis par défaut : partout, sauf les vocaux en cloud (la voix d'un tiers qui n'a rien accepté). */
export const defaultUses = (id: SttProviderId): SttProviderEntry['uses'] => ({ calls: true, voiceNotes: !isSttCloudProvider(id) });

/**
 * URL d'un serveur `custom` : appelée par le NAVIGATEUR des membres. HTTPS, ou HTTP vers la boucle locale seulement
 * (le navigateur bloque le reste depuis une page HTTPS) ; ni identifiants, ni paramètres, ni fragment.
 * Renvoie l'URL canonique (sans `/` final), ou null.
 */
export function canonicalSttEndpoint(raw: string): string | null {
    let u: URL;
    try { u = new URL(raw); } catch { return null; }
    const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) return null;
    if (u.username || u.password || u.search || u.hash) return null;
    const canonical = u.origin + u.pathname.replace(/\/+$/, '');
    return canonical.length <= MAX_URL ? canonical : null;
}

function cleanModels(id: SttProviderId, raw: unknown): string[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: string[] = [];
    for (const m of raw) {
        const v = typeof m === 'string' ? m.trim() : '';
        const ok = id === 'local' ? isLocalModelId(v) : MODEL_ID.test(v);
        if (ok && !out.includes(v)) out.push(v);
        if (out.length >= MAX_STT_MODELS) break;
    }
    return out;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Lecture tolérante d'une entrée : une URL refusée est retirée (l'écriture, elle, la refuse : `applySttUpdate`). */
export function cleanSttEntry(id: SttProviderId, raw: any): SttProviderEntry {
    let models = cleanModels(id, raw?.models);
    let modelId = str(typeof raw?.modelId === 'string' ? raw.modelId.trim() : undefined);
    if (id === 'local') {
        if (!(modelId === AUTO_MODEL || isLocalModelId(modelId))) modelId = AUTO_MODEL;
        if (models && !models.length) models = undefined;
        if (models && modelId !== AUTO_MODEL && !models.includes(modelId!)) models.push(modelId!);
    } else {
        if (modelId && !MODEL_ID.test(modelId)) modelId = undefined;
        modelId ??= models?.[0];
        if (modelId) models = models?.includes(modelId) ? models : [modelId, ...(models ?? [])].slice(0, MAX_STT_MODELS);
    }
    const endpointUrl = id === 'custom' && str(raw?.endpointUrl) ? canonicalSttEndpoint(raw.endpointUrl) ?? undefined : undefined;
    const gatewayUrl = id === 'gateway' && str(raw?.gatewayUrl) ? canonicalGatewayUrl(raw.gatewayUrl) ?? undefined : undefined;
    const u = raw?.uses;
    const def = defaultUses(id);
    return {
        enabled: raw?.enabled === true,
        ...(modelId && { modelId }),
        ...(models?.length && { models }),
        ...(endpointUrl && { endpointUrl }),
        ...(gatewayUrl && { gatewayUrl }),
        ...(raw?.hasApiKey === true && { hasApiKey: true }),
        ...(raw?.acceptedCloud === true && { acceptedCloud: true }),
        uses: {
            calls: typeof u?.calls === 'boolean' ? u.calls : def.calls,
            voiceNotes: typeof u?.voiceNotes === 'boolean' ? u.voiceNotes : def.voiceNotes,
        },
    };
}

export const defaultSttConfig = (): SttConfig => ({
    defaultProvider: 'local',
    providers: { local: { enabled: true, modelId: AUTO_MODEL, uses: defaultUses('local') } },
    allowMemberChoice: true,
});

/** Lecture tolérante de `aiConfig.transcription`. Aucun fournisseur activé : on retombe sur le local. */
export function normalizeSttConfig(raw: unknown): SttConfig {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultSttConfig();
    const r = raw as { providers?: unknown; defaultProvider?: unknown; allowMemberChoice?: unknown };
    const providers: SttConfig['providers'] = {};
    if (r.providers && typeof r.providers === 'object') {
        for (const id of STT_PROVIDER_IDS) {
            const e = (r.providers as Record<string, unknown>)[id];
            if (e && typeof e === 'object') providers[id] = cleanSttEntry(id, e);
        }
    }
    const enabled: SttProviderId[] = STT_PROVIDER_IDS.filter(id => providers[id]?.enabled);
    if (!enabled.length) {
        providers.local = { ...(providers.local ?? cleanSttEntry('local', {})), enabled: true };
        enabled.push('local');
    }
    const wanted = r.defaultProvider;
    const defaultProvider = isSttProviderId(wanted) && providers[wanted]?.enabled ? wanted : enabled[0]!;
    return { defaultProvider, providers, allowMemberChoice: r.allowMemberChoice !== false };
}

export function parseSttKeys(json: string | null | undefined): SttKeys {
    if (!json) return {};
    try {
        const parsed = JSON.parse(json);
        const keys: SttKeys = {};
        for (const id of STT_CLOUD_PROVIDER_IDS) if (typeof parsed?.[id] === 'string' && parsed[id]) keys[id] = parsed[id];
        return keys;
    } catch {
        return {};
    }
}

/** Config écrite dans `aiConfig.transcription` : `hasApiKey` recalculé depuis les clés réellement stockées. */
export function sttToStored(cfg: SttConfig, keys: SttKeys): SttConfig {
    const providers: SttConfig['providers'] = {};
    for (const id of STT_PROVIDER_IDS) {
        const e = cfg.providers[id];
        if (!e) continue;
        const { hasApiKey: _ignored, ...rest } = e;
        providers[id] = isSttCloudProvider(id) ? { ...rest, hasApiKey: !!keys[id] } : rest;
    }
    return { defaultProvider: cfg.defaultProvider, providers, allowMemberChoice: cfg.allowMemberChoice };
}

/**
 * Écriture de `aiConfig.transcription` par l'admin. `incoming` : `undefined` = inchangé (ancien client), `null` = retour
 * à la config par défaut et suppression de toutes les clés ; sinon la nouvelle config, avec, par fournisseur cloud,
 * `apiKey` (chaîne = nouvelle clé, `null` = suppression, absente = gardée).
 *
 * Refus : URL `custom`/`gateway` invalide, clé illisible, fournisseur cloud activé sans clé ou sans l'accord de l'admin.
 */
export function applySttUpdate(incoming: unknown, storedRaw: unknown, storedKeysJson: string | null | undefined): { config: SttConfig | undefined; keysJson: string | null } {
    const keys = parseSttKeys(storedKeysJson);
    if (incoming === undefined) {
        const stored = storedRaw === undefined || storedRaw === null ? undefined : sttToStored(normalizeSttConfig(storedRaw), keys);
        return { config: stored, keysJson: Object.keys(keys).length ? JSON.stringify(keys) : null };
    }
    if (incoming === null) return { config: undefined, keysJson: null };
    if (typeof incoming !== 'object' || Array.isArray(incoming)) throw new SttConfigError('Configuration de transcription illisible.', 'stt_config_invalid');

    const rawProviders = ((incoming as { providers?: unknown }).providers ?? {}) as Record<string, any>;
    for (const id of STT_PROVIDER_IDS) {
        const e = rawProviders[id];
        if (!e || typeof e !== 'object') continue;
        if (id === 'custom' && str(e.endpointUrl) && !canonicalSttEndpoint(e.endpointUrl)) {
            throw new SttConfigError('URL du serveur de transcription refusée (HTTPS requis, ou HTTP vers localhost ; sans identifiants ni paramètres).', 'stt_endpoint_invalid');
        }
        if (id === 'gateway' && str(e.gatewayUrl) && !canonicalGatewayUrl(e.gatewayUrl)) {
            throw new SttConfigError('URL de passerelle refusée (HTTPS requis, origine autorisée, sans identifiants ni paramètres).', 'stt_gateway_invalid');
        }
        if (isSttCloudProvider(id)) {
            const k = e.apiKey;
            if (k === null) delete keys[id];
            else if (typeof k === 'string' && k.trim()) {
                const key = k.trim();
                if (key.length > MAX_KEY || /[\r\n]/.test(key)) throw new SttConfigError('Clé du fournisseur de transcription invalide.', 'stt_key_invalid');
                keys[id] = key;
            }
        }
    }

    const cfg = normalizeSttConfig(incoming);
    for (const id of STT_CLOUD_PROVIDER_IDS) {
        const e = cfg.providers[id];
        if (!e?.enabled) continue;
        if (!keys[id]) throw new SttConfigError('Une clé API est obligatoire pour activer ce fournisseur de transcription.', 'stt_key_required');
        if (!e.acceptedCloud) throw new SttConfigError("L'accord pour envoyer l'audio à ce fournisseur est obligatoire.", 'stt_cloud_consent_required');
    }
    return { config: sttToStored(cfg, keys), keysJson: Object.keys(keys).length ? JSON.stringify(keys) : null };
}

/** Pourquoi un fournisseur n'est pas utilisable pour cet usage ; `null` s'il l'est (miroir de l'app). */
export function sttUnusable(cfg: SttConfig, id: SttProviderId, usage: SttUsage, cloudAllowed: boolean, keys?: SttKeys): string | null {
    const e = cfg.providers[id];
    if (!e?.enabled) return 'disabled';
    if (!e.uses[usage]) return 'usage';
    if (isSttCloudProvider(id)) {
        if (!cloudAllowed) return 'cloud_policy';
        if (!e.acceptedCloud || !e.modelId || (keys ? !keys[id] : !e.hasApiKey)) return 'incomplete';
    }
    if (id === 'custom' && (!e.endpointUrl || !e.modelId)) return 'incomplete';
    if (id === 'gateway' && (!e.gatewayUrl || !e.modelId)) return 'incomplete';
    return null;
}

/** Modèle d'une requête : celui demandé s'il est dans la liste de l'admin, sinon le défaut ; hors liste → null. */
export function resolveSttModel(entry: SttProviderEntry | undefined, requested: unknown): string | null {
    if (requested === undefined || requested === null || requested === '') return entry?.modelId ?? null;
    if (typeof requested !== 'string') return null;
    const allowed = entry?.models ?? (entry?.modelId ? [entry.modelId] : []);
    return allowed.includes(requested) ? requested : null;
}
