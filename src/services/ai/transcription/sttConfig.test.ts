import { describe, expect, test } from 'bun:test';
import { applyAiConfigUpdate } from '../orgAiConfig.js';
import { applySttUpdate, canonicalSttEndpoint, normalizeSttConfig, parseSttKeys, resolveSttModel, sttUnusable } from './sttConfig.js';
import { checkWav, relayTranscription, silentWav, SttQuota, SttRelayError } from './sttRelay.js';

describe('normalisation', () => {
    test('absente ou illisible : Whisper local en automatique', () => {
        for (const raw of [undefined, null, 'x', [], {}]) {
            const c = normalizeSttConfig(raw);
            expect(c.defaultProvider).toBe('local');
            expect(c.providers.local).toMatchObject({ enabled: true, modelId: 'auto' });
        }
    });

    test('aucun fournisseur activé : le local est réactivé', () => {
        const c = normalizeSttConfig({ providers: { mistral: { enabled: false } } });
        expect(c.providers.local?.enabled).toBe(true);
        expect(c.defaultProvider).toBe('local');
    });

    test('modèles locaux : catalogue seulement, défaut ajouté à la liste', () => {
        const c = normalizeSttConfig({ providers: { local: { enabled: true, modelId: 'whisper-small', models: ['whisper-tiny', 'evil/model', 'whisper-tiny'] } } });
        expect(c.providers.local).toMatchObject({ modelId: 'whisper-small', models: ['whisper-tiny', 'whisper-small'] });
        expect(normalizeSttConfig({ providers: { local: { enabled: true, modelId: 'hf/inconnu' } } }).providers.local?.modelId).toBe('auto');
    });

    test('usages par défaut : vocaux interdits au cloud', () => {
        const c = normalizeSttConfig({ providers: { mistral: { enabled: true }, custom: { enabled: true } } });
        expect(c.providers.mistral?.uses).toEqual({ calls: true, voiceNotes: false });
        expect(c.providers.custom?.uses).toEqual({ calls: true, voiceNotes: true });
    });

    test('URL du serveur custom : HTTPS ou boucle locale, sans identifiants', () => {
        expect(canonicalSttEndpoint('https://stt.example.org/v1/')).toBe('https://stt.example.org/v1');
        expect(canonicalSttEndpoint('http://localhost:8000')).toBe('http://localhost:8000');
        expect(canonicalSttEndpoint('http://10.0.0.2:8000')).toBeNull(); // check-secrets:allow (adresse privée factice : cas de refus testé)
        expect(canonicalSttEndpoint('https://u:p@stt.example.org')).toBeNull();
        expect(canonicalSttEndpoint('https://stt.example.org/?k=1')).toBeNull();
        expect(canonicalSttEndpoint('file:///etc/passwd')).toBeNull();
    });

    test('modèle demandé hors liste : refusé', () => {
        const e = normalizeSttConfig({ providers: { mistral: { enabled: true, modelId: 'a', models: ['b'] } } }).providers.mistral;
        expect(resolveSttModel(e, undefined)).toBe('a');
        expect(resolveSttModel(e, 'b')).toBe('b');
        expect(resolveSttModel(e, 'c')).toBeNull();
    });

    test('utilisable : politique cloud, clé et accord exigés', () => {
        const c = normalizeSttConfig({ providers: { mistral: { enabled: true, modelId: 'm', acceptedCloud: true } } });
        expect(sttUnusable(c, 'mistral', 'calls', true, { mistral: 'k' })).toBeNull();
        expect(sttUnusable(c, 'mistral', 'calls', false, { mistral: 'k' })).toBe('cloud_policy');
        expect(sttUnusable(c, 'mistral', 'calls', true, {})).toBe('incomplete');
        expect(sttUnusable(c, 'mistral', 'voiceNotes', true, { mistral: 'k' })).toBe('usage');
    });
});

describe('écriture', () => {
    const on = { enabled: true, modelId: 'voxtral-mini-latest', acceptedCloud: true };

    test('clé ajoutée, gardée, puis supprimée ; jamais dans la config lisible', () => {
        const a = applySttUpdate({ providers: { mistral: { ...on, apiKey: ' sk-1 ' } } }, undefined, null);
        expect(parseSttKeys(a.keysJson)).toEqual({ mistral: 'sk-1' });
        expect(JSON.stringify(a.config)).not.toContain('sk-1');
        expect(a.config?.providers.mistral?.hasApiKey).toBe(true);
        const b = applySttUpdate({ providers: { mistral: on } }, a.config, a.keysJson);
        expect(parseSttKeys(b.keysJson)).toEqual({ mistral: 'sk-1' });
        const c = applySttUpdate({ providers: { mistral: { enabled: false, apiKey: null } } }, b.config, b.keysJson);
        expect(c.keysJson).toBeNull();
        expect(c.config?.providers.mistral?.hasApiKey).toBe(false);
    });

    test('`hasApiKey` envoyé par le client ignoré', () => {
        const r = applySttUpdate({ providers: { scaleway: { enabled: false, hasApiKey: true } } }, undefined, null);
        expect(r.config?.providers.scaleway?.hasApiKey).toBe(false);
    });

    test('refus : cloud activé sans clé ou sans accord, URL refusée, clé illisible', () => {
        expect(() => applySttUpdate({ providers: { mistral: { enabled: true, acceptedCloud: true } } }, undefined, null)).toThrow();
        expect(() => applySttUpdate({ providers: { mistral: { enabled: true, apiKey: 'k' } } }, undefined, null)).toThrow();
        expect(() => applySttUpdate({ providers: { custom: { enabled: true, endpointUrl: 'http://10.0.0.1' } } }, undefined, null)).toThrow(); // check-secrets:allow (adresse privée factice : cas de refus testé)
        expect(() => applySttUpdate({ providers: { mistral: { ...on, apiKey: 'a\nb' } } }, undefined, null)).toThrow();
    });

    test('absente : inchangée ; null : retirée avec ses clés', () => {
        const stored = applySttUpdate({ providers: { mistral: { ...on, apiKey: 'k' } } }, undefined, null);
        expect(applySttUpdate(undefined, stored.config, stored.keysJson).keysJson).toBe(stored.keysJson);
        expect(applySttUpdate(null, stored.config, stored.keysJson)).toEqual({ config: undefined, keysJson: null });
    });

    test('par aiConfig : un ancien client sans `transcription` ne l\'efface pas', () => {
        const first = applyAiConfigUpdate({ providers: { local: { enabled: true } }, transcription: { providers: { mistral: { ...on, apiKey: 'k' } } } }, { activeModulesAiConfig: undefined });
        expect(parseSttKeys(first.transcriptionKeysJson)).toEqual({ mistral: 'k' });
        const again = applyAiConfigUpdate({ providers: { local: { enabled: true } } }, {
            activeModulesAiConfig: first.storedConfig, transcriptionKeys: first.transcriptionKeysJson,
        });
        expect((again.storedConfig.transcription as { providers: Record<string, unknown> }).providers.mistral).toMatchObject({ enabled: true, hasApiKey: true });
        expect(again.transcriptionKeysJson).toBe(first.transcriptionKeysJson);
        expect(() => applyAiConfigUpdate({ providers: { local: { enabled: true } }, transcription: { providers: { mistral: { enabled: true } } } }, { activeModulesAiConfig: undefined })).toThrow();
    });
});

describe('relais', () => {
    test('WAV : seul le format de l\'app passe', () => {
        expect(checkWav(silentWav(2))).toEqual({ ok: true, seconds: 2 });
        const w = silentWav(1);
        new DataView(w.buffer).setUint32(24, 44100, true);
        expect(checkWav(w).ok).toBe(false);
        expect(checkWav(silentWav(1).subarray(0, 100)).ok).toBe(false);
        expect(checkWav(silentWav(40)).ok).toBe(false);
    });

    test('appelle l\'URL fixe du fournisseur, sans redirection, et rend le texte', async () => {
        let seen: { url: string; init: RequestInit } | null = null;
        const fake = (async (url: string, init: RequestInit) => {
            seen = { url, init };
            return new Response(JSON.stringify({ text: 'salut' }), { status: 200 });
        }) as unknown as typeof fetch;
        const text = await relayTranscription({ provider: 'ovhcloud', apiKey: 'k', model: 'whisper-large-v3', lang: 'fr', wav: silentWav(1) }, fake);
        expect(text).toBe('salut');
        expect(seen!.url).toBe('https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/audio/transcriptions');
        expect(seen!.init.redirect).toBe('error');
        expect((seen!.init.headers as Record<string, string>).Authorization).toBe('Bearer k');
        const form = seen!.init.body as FormData;
        expect(form.get('model')).toBe('whisper-large-v3');
        expect(form.get('language')).toBe('fr');
    });

    test('Gemini : chat avec l\'audio en input_audio, consigne fixe, texte de la réponse', async () => {
        let seen: { url: string; init: RequestInit } | null = null;
        const fake = (async (url: string, init: RequestInit) => {
            seen = { url, init };
            return new Response(JSON.stringify({ choices: [{ message: { content: '  bonjour à tous \n' } }] }), { status: 200 });
        }) as unknown as typeof fetch;
        const wav = silentWav(1);
        const text = await relayTranscription({ provider: 'gemini', apiKey: 'g', model: 'gemini-2.5-flash', lang: 'fr', wav }, fake);
        expect(text).toBe('bonjour à tous');
        expect(seen!.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
        expect(seen!.init.redirect).toBe('error');
        const body = JSON.parse(seen!.init.body as string);
        expect(body.model).toBe('gemini-2.5-flash');
        const [prompt, audio] = body.messages[0].content;
        expect(prompt.text).toContain('French');
        expect(audio).toEqual({ type: 'input_audio', input_audio: { format: 'wav', data: Buffer.from(wav).toString('base64') } });
        const bad = (async () => new Response(JSON.stringify({ choices: [] }), { status: 200 })) as unknown as typeof fetch;
        await expect(relayTranscription({ provider: 'gemini', apiKey: 'g', model: 'm', wav }, bad)).rejects.toThrow('stt_provider_error');
    });

    test('OpenAI : route de transcription à l\'URL fixe', async () => {
        let url = '';
        const fake = (async (u: string) => { url = u; return new Response(JSON.stringify({ text: 'ok' }), { status: 200 }); }) as unknown as typeof fetch;
        expect(await relayTranscription({ provider: 'openai', apiKey: 'k', model: 'gpt-4o-mini-transcribe', wav: silentWav(1) }, fake)).toBe('ok');
        expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    });

    test('erreurs du fournisseur traduites en codes', async () => {
        const status = (s: number) => (async () => new Response('{"error":"détails internes"}', { status: s })) as unknown as typeof fetch;
        const code = async (f: typeof fetch) => {
            try { await relayTranscription({ provider: 'mistral', apiKey: 'k', model: 'm', wav: silentWav(1) }, f); return null; } catch (e) { return (e as SttRelayError).code; }
        };
        expect(await code(status(401))).toBe('stt_key_rejected');
        expect(await code(status(429))).toBe('stt_rate_limited');
        expect(await code(status(400))).toBe('stt_rejected');
        expect(await code(status(503))).toBe('stt_provider_error');
        expect(await code((async () => { throw new Error('dns'); }) as unknown as typeof fetch)).toBe('stt_unreachable');
    });

    test('quota : par personne et par org, sur l\'heure', () => {
        let t = 0;
        const q = new SttQuota({ secondsPerUserHour: 10, secondsPerOrgHour: 15 }, () => t);
        expect(q.admit('o', 'a', 8)).toBe(true);
        expect(q.admit('o', 'a', 3)).toBe(false);
        expect(q.admit('o', 'b', 7)).toBe(true);
        expect(q.admit('o', 'c', 1)).toBe(false);
        t = 3_600_000;
        expect(q.admit('o', 'a', 8)).toBe(true);
    });
});
