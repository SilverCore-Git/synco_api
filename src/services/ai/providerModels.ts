import { ANTHROPIC_VERSION } from './providerAdapters/anthropic.js';
import { classifyKeyTestStatus, type KeyTestCode, type TestableKind } from './providerKeyTest.js';

/**
 * Liste des modèles qu'une clé cloud peut utiliser, lue chez le fournisseur (réglages : « Modèle à utiliser »).
 *
 * Mêmes invariants que providerKeyTest.ts :
 *  - `GET` vers une URL FIXE de la table ci-dessous, redirections refusées : rien de l'adresse ne vient du client ;
 *  - seuls des identifiants de modèle sortent, filtrés par une expression stricte : jamais la clé ni un texte libre
 *    du fournisseur ; rien n'est journalisé ni stocké.
 */

export interface ModelListResult { ok: boolean; code: KeyTestCode; models: string[] }

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const MAX_MODELS = 500;
const MAX_BODY = 4 * 1024 * 1024;

interface Listed { id: string; created: number }
interface Target { url: string; headers: (key: string) => Record<string, string>; parse: (body: any) => Listed[] }

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Modèles OpenAI qui ne servent pas à discuter (images, voix, vecteurs…) : la saisie libre reste possible. */
const OPENAI_NON_CHAT = /(embedding|whisper|tts|dall-e|davinci|babbage|moderation|transcribe|image|audio|realtime|search|sora)/i;
const MISTRAL_NON_CHAT = /(embed|moderation|ocr)/i;

const TARGETS: Record<TestableKind, Target> = {
    openai: {
        url: 'https://api.openai.com/v1/models',
        headers: (key) => ({ authorization: `Bearer ${key}` }),
        parse: (b) => arr(b?.data)
            .filter((m) => typeof m?.id === 'string' && !OPENAI_NON_CHAT.test(m.id))
            .map((m) => ({ id: m.id, created: num(m.created) })),
    },
    mistral: {
        url: 'https://api.mistral.ai/v1/models',
        headers: (key) => ({ authorization: `Bearer ${key}` }),
        parse: (b) => arr(b?.data)
            .filter((m) => typeof m?.id === 'string' && m?.capabilities?.completion_chat !== false && !MISTRAL_NON_CHAT.test(m.id))
            .map((m) => ({ id: m.id, created: num(m.created) })),
    },
    anthropic: {
        url: 'https://api.anthropic.com/v1/models?limit=1000',
        headers: (key) => ({ 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION }),
        parse: (b) => arr(b?.data)
            .filter((m) => typeof m?.id === 'string')
            .map((m) => ({ id: m.id, created: typeof m.created_at === 'string' ? Date.parse(m.created_at) / 1000 || 0 : 0 })),
    },
    gemini: {
        url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
        headers: (key) => ({ 'x-goog-api-key': key }),
        parse: (b) => arr(b?.models)
            .filter((m) => typeof m?.name === 'string' && arr(m.supportedGenerationMethods).includes('generateContent'))
            .map((m) => ({ id: String(m.name).replace(/^models\//, ''), created: 0 })),
    },
};

/** Identifiants valides, sans doublon, les plus récents d'abord (puis ordre alphabétique inverse : versions hautes en tête). */
export function cleanModelList(items: Listed[]): string[] {
    const seen = new Map<string, number>();
    for (const { id, created } of items) {
        if (!MODEL_ID.test(id)) continue;
        seen.set(id, Math.max(seen.get(id) ?? 0, created));
    }
    return [...seen.entries()]
        .sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0], 'en', { numeric: true }))
        .slice(0, MAX_MODELS)
        .map(([id]) => id);
}

export async function listProviderModels(
    kind: TestableKind,
    apiKey: string,
    fetchImpl: typeof fetch = fetch,
): Promise<ModelListResult> {
    const target = TARGETS[kind];
    let res: Response;
    try {
        res = await fetchImpl(target.url, {
            method: 'GET',
            headers: target.headers(apiKey),
            redirect: 'error',
            signal: AbortSignal.timeout(10000),
        });
    } catch {
        return { ok: false, code: 'unreachable', models: [] };
    }
    const code = classifyKeyTestStatus(kind, res.status);
    if (code !== 'ok') {
        // Le corps d'une erreur n'est jamais lu : il pourrait recopier la clé.
        void res.body?.cancel().catch(() => undefined);
        return { ok: false, code, models: [] };
    }
    try {
        const text = await res.text();
        if (text.length > MAX_BODY) return { ok: false, code: 'provider_error', models: [] };
        return { ok: true, code: 'ok', models: cleanModelList(target.parse(JSON.parse(text))) };
    } catch {
        return { ok: false, code: 'provider_error', models: [] };
    }
}
