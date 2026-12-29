import { STT_CLOUD_ENDPOINTS, STT_CLOUD_STYLE, type SttCloudProviderId } from './sttConfig.js';

/**
 * Relais de transcription vers un fournisseur cloud (TRANSCRIPTION_PROVIDERS_FEATURE.md §5, chemin A).
 *
 * L'audio traverse l'API EN MÉMOIRE seulement : ni disque, ni journal du contenu ou du texte rendu. Le corps accepté est
 * étroit : un WAV PCM 16 bits, mono, 16 kHz (ce que produit l'app), d'au plus `MAX_SECONDS`.
 */

export const SAMPLE_RATE = 16000;
/** Une fenêtre du pipeline fait au plus 30 s ; un peu de marge pour l'en-tête et l'arrondi. */
export const MAX_SECONDS = 31;
export const MAX_WAV_BYTES = 44 + MAX_SECONDS * SAMPLE_RATE * 2;
const PROVIDER_TIMEOUT_MS = 30_000;
const MAX_TEXT = 20_000;

export type WavCheck = { ok: true; seconds: number } | { ok: false };

/**
 * Vérifie l'en-tête : RIFF/WAVE, bloc `fmt ` PCM (1), 1 canal, 16 000 Hz, 16 bits, bloc `data` de la bonne taille.
 * Tout autre contenu est refusé avant d'être transmis au fournisseur.
 */
export function checkWav(buf: Uint8Array): WavCheck {
    if (buf.length < 44 || buf.length > MAX_WAV_BYTES) return { ok: false };
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const tag = (o: number) => String.fromCharCode(buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!);
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ') return { ok: false };
    if (dv.getUint32(16, true) !== 16) return { ok: false };
    const format = dv.getUint16(20, true);
    const channels = dv.getUint16(22, true);
    const rate = dv.getUint32(24, true);
    const bits = dv.getUint16(34, true);
    if (format !== 1 || channels !== 1 || rate !== SAMPLE_RATE || bits !== 16) return { ok: false };
    if (tag(36) !== 'data') return { ok: false };
    const dataLen = dv.getUint32(40, true);
    if (dataLen === 0 || dataLen % 2 !== 0 || 44 + dataLen !== buf.length) return { ok: false };
    const seconds = dataLen / 2 / SAMPLE_RATE;
    return seconds <= MAX_SECONDS ? { ok: true, seconds } : { ok: false };
}

export type RelayError = 'stt_unreachable' | 'stt_key_rejected' | 'stt_rejected' | 'stt_provider_error' | 'stt_rate_limited';

export class SttRelayError extends Error {
    constructor(readonly code: RelayError) {
        super(code);
    }
}

export interface RelayInput {
    provider: SttCloudProviderId;
    apiKey: string;
    model: string;
    /** Code ISO 639-1 (deux lettres) ; absent : détection par le fournisseur. */
    lang?: string;
    wav: Uint8Array;
}

/** Nom des langues pour la consigne du mode `chat-audio` (le code ISO suffit aux autres). */
const LANG_NAMES: Record<string, string> = { fr: 'French', en: 'English', de: 'German', es: 'Spanish', it: 'Italian', nl: 'Dutch', pt: 'Portuguese' };

/** Consigne fixe du mode `chat-audio` : aucun texte venu du client n'y entre, seulement un code de langue validé. */
export function chatAudioPrompt(lang?: string): string {
    const l = lang ? (LANG_NAMES[lang] ?? lang) : null;
    return 'Transcribe this audio verbatim' + (l ? ` (spoken language: ${l})` : '') + '. Reply with the transcript only: '
        + 'no introduction, no translation, no comment, no timestamps. If there is no intelligible speech, reply with nothing.';
}

function base64(bytes: Uint8Array): string {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function buildRequest(input: RelayInput): { headers: Record<string, string>; body: string | FormData } {
    const auth = { Authorization: `Bearer ${input.apiKey}` };
    if (STT_CLOUD_STYLE[input.provider] === 'chat-audio') {
        return {
            headers: { ...auth, 'content-type': 'application/json' },
            body: JSON.stringify({
                model: input.model,
                temperature: 0,
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'text', text: chatAudioPrompt(input.lang) },
                        { type: 'input_audio', input_audio: { data: base64(input.wav), format: 'wav' } },
                    ],
                }],
            }),
        };
    }
    const form = new FormData();
    form.append('file', new Blob([input.wav], { type: 'audio/wav' }), 'audio.wav');
    form.append('model', input.model);
    if (input.lang) form.append('language', input.lang);
    form.append('response_format', 'json');
    return { headers: auth, body: form };
}

function textOf(provider: SttCloudProviderId, body: unknown): string | null {
    if (STT_CLOUD_STYLE[provider] === 'chat-audio') {
        const content = (body as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices?.[0]?.message?.content;
        return typeof content === 'string' ? content.trim() : null;
    }
    const text = (body as { text?: unknown } | null)?.text;
    return typeof text === 'string' ? text : null;
}

/**
 * Appelle le fournisseur à l'URL FIXE de `STT_CLOUD_ENDPOINTS` (route de transcription, ou chat avec l'audio pour
 * Gemini). Rend le texte brut. Les messages d'erreur du fournisseur ne sont jamais renvoyés tels quels (ils peuvent
 * citer la requête).
 */
export async function relayTranscription(input: RelayInput, fetchImpl: typeof fetch = fetch): Promise<string> {
    const { headers, body: reqBody } = buildRequest(input);
    let res: Response;
    try {
        res = await fetchImpl(STT_CLOUD_ENDPOINTS[input.provider], {
            method: 'POST',
            headers,
            body: reqBody,
            redirect: 'error',
            signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        });
    } catch {
        throw new SttRelayError('stt_unreachable');
    }
    if (res.status === 401 || res.status === 403) throw new SttRelayError('stt_key_rejected');
    if (res.status === 429) throw new SttRelayError('stt_rate_limited');
    if (res.status >= 400 && res.status < 500) throw new SttRelayError('stt_rejected');
    if (!res.ok) throw new SttRelayError('stt_provider_error');
    let body: unknown;
    try { body = await res.json(); } catch { throw new SttRelayError('stt_provider_error'); }
    const text = textOf(input.provider, body);
    if (text === null) throw new SttRelayError('stt_provider_error');
    return text.slice(0, MAX_TEXT);
}

/** Une seconde de silence en WAV valide : l'audio du « Tester la clé » des paramètres. */
export function silentWav(seconds = 1): Uint8Array {
    const dataLen = seconds * SAMPLE_RATE * 2;
    const buf = new Uint8Array(44 + dataLen);
    const dv = new DataView(buf.buffer);
    const put = (o: number, s: string) => { for (let i = 0; i < 4; i++) buf[o + i] = s.charCodeAt(i); };
    put(0, 'RIFF'); dv.setUint32(4, 36 + dataLen, true); put(8, 'WAVE');
    put(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, SAMPLE_RATE, true); dv.setUint32(28, SAMPLE_RATE * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    put(36, 'data'); dv.setUint32(40, dataLen, true);
    return buf;
}

// --- Quotas (secondes d'audio par heure, en mémoire, comme `webQuota.ts`) --------------------------------------------

export interface SttQuotaLimits {
    secondsPerUserHour: number;
    secondsPerOrgHour: number;
}

const intOr = (v: string | undefined, d: number): number => {
    const n = Number.parseInt(v ?? '', 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : d;
};

/** `STT_SECONDS_PER_USER_HOUR` (défaut 3 600 : une heure de parole), `STT_SECONDS_PER_ORG_HOUR` (défaut 36 000). */
export function readSttQuotaLimits(env: Record<string, string | undefined> = process.env): SttQuotaLimits {
    return {
        secondsPerUserHour: intOr(env.STT_SECONDS_PER_USER_HOUR, 3600),
        secondsPerOrgHour: intOr(env.STT_SECONDS_PER_ORG_HOUR, 36_000),
    };
}

const HOUR_MS = 3_600_000;

export class SttQuota {
    private readonly windows = new Map<string, { start: number; seconds: number }>();

    constructor(private readonly limits: SttQuotaLimits = readSttQuotaLimits(), private readonly now: () => number = Date.now) {}

    /** Admet et compte `seconds` d'audio, ou rend `false` sans rien compter. */
    admit(orgId: string, userId: string, seconds: number): boolean {
        const t = this.now();
        const u = this.window(`u:${orgId}:${userId}`, t);
        const o = this.window(`o:${orgId}`, t);
        if (u.seconds + seconds > this.limits.secondsPerUserHour || o.seconds + seconds > this.limits.secondsPerOrgHour) return false;
        u.seconds += seconds;
        o.seconds += seconds;
        return true;
    }

    orgUsage(orgId: string): { seconds: number; limit: number; resetsAt: number | null } {
        const w = this.windows.get(`o:${orgId}`);
        const live = w && this.now() - w.start < HOUR_MS ? w : null;
        return { seconds: Math.round(live?.seconds ?? 0), limit: this.limits.secondsPerOrgHour, resetsAt: live ? live.start + HOUR_MS : null };
    }

    private window(key: string, t: number) {
        let w = this.windows.get(key);
        if (!w || t - w.start >= HOUR_MS) {
            w = { start: t, seconds: 0 };
            this.windows.set(key, w);
        }
        return w;
    }
}

export const sttQuota = new SttQuota();
