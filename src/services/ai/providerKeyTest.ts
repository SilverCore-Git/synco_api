import { ANTHROPIC_VERSION } from './providerAdapters/anthropic.js';

/**
 * Test d'une clé de fournisseur cloud (« Connecter Claude / Mistral / Gemini », PC152).
 *
 * Invariants (verrouillés par providerKeyTest.test.ts) :
 *  - l'appel est une requête `GET` vers une URL FIXE de la table ci-dessous : jamais une adresse, un chemin ni un
 *    en-tête venus du client (pas de SSRF), redirections refusées ;
 *  - le résultat est `{ ok, code }` : ni la clé, ni un texte du fournisseur n'en sortent ; rien n'est journalisé ici ;
 *  - rien n'est stocké : la clé n'existe que le temps de l'appel.
 */

export const TESTABLE_KINDS = ['openai', 'mistral', 'gemini', 'anthropic'] as const;
export type TestableKind = (typeof TESTABLE_KINDS)[number];
export const isTestableKind = (v: unknown): v is TestableKind =>
    typeof v === 'string' && (TESTABLE_KINDS as readonly string[]).includes(v);

export type KeyTestCode = 'ok' | 'invalid_key' | 'rate_limited' | 'provider_error' | 'unreachable';
export interface KeyTestResult { ok: boolean; code: KeyTestCode }

interface Target { url: string; headers: (key: string) => Record<string, string> }

const TARGETS: Record<TestableKind, Target> = {
    anthropic: {
        url: 'https://api.anthropic.com/v1/models?limit=1',
        headers: (key) => ({ 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION }),
    },
    openai: { url: 'https://api.openai.com/v1/models', headers: (key) => ({ authorization: `Bearer ${key}` }) },
    mistral: { url: 'https://api.mistral.ai/v1/models', headers: (key) => ({ authorization: `Bearer ${key}` }) },
    gemini: {
        url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        headers: (key) => ({ 'x-goog-api-key': key }),
    },
};

/** Clé plausible : caractères ASCII imprimables sans espace (aucun saut de ligne : pas d'injection d'en-tête). */
export const isPlausibleKey = (v: unknown): v is string => typeof v === 'string' && /^[\x21-\x7E]{8,4096}$/.test(v);

/** Statut HTTP → code. Gemini répond 400 (`API_KEY_INVALID`) à une clé inconnue. */
export function classifyKeyTestStatus(kind: TestableKind, status: number): KeyTestCode {
    if (status >= 200 && status < 300) return 'ok';
    if (status === 401 || status === 403) return 'invalid_key';
    if (status === 400 && kind === 'gemini') return 'invalid_key';
    if (status === 429) return 'rate_limited';
    return 'provider_error';
}

export async function testProviderKey(
    kind: TestableKind,
    apiKey: string,
    fetchImpl: typeof fetch = fetch,
): Promise<KeyTestResult> {
    const target = TARGETS[kind];
    try {
        const res = await fetchImpl(target.url, {
            method: 'GET',
            headers: target.headers(apiKey),
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
        });
        // Le corps n'est jamais lu : il pourrait recopier la clé.
        void res.body?.cancel().catch(() => undefined);
        const code = classifyKeyTestStatus(kind, res.status);
        return { ok: code === 'ok', code };
    } catch {
        return { ok: false, code: 'unreachable' };
    }
}
