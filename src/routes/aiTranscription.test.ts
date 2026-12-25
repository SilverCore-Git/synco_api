import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import type { PolicyFeature } from '@/services/aiRuntime/featurePolicyContract.js';
import { SttQuota, silentWav, SttRelayError, type RelayInput } from '@/services/ai/transcription/sttRelay.js';
import { createAiTranscriptionRouter, type AiTranscriptionDeps } from './aiTranscription.js';

// Relais de transcription cloud : chaque garde est testée par un cas qui passe sans elle (fournisseur, usage, politiques,
// accord à l'appel, accès au fichier, format de l'audio, quota). Sans base ni réseau : dépendances injectées.

const ORG = 'org-1';
const A = 'admin-1';
const M = 'member-1';

let server: TestServer;
let relayed: RelayInput[];
let policies: Set<PolicyFeature>;
let consent: Awaited<ReturnType<AiTranscriptionDeps['callConsent']>>;
let fileOk: boolean;
let quota: SttQuota;
let transcription: unknown;
let keysJson: string | null;
let relayError: SttRelayError | null;

const enabledMistral = () => ({
    defaultProvider: 'mistral',
    providers: {
        local: { enabled: true },
        mistral: { enabled: true, modelId: 'voxtral-mini-latest', models: ['voxtral-mini-latest', 'voxtral-small'], acceptedCloud: true, hasApiKey: true, uses: { calls: true, voiceNotes: true } },
    },
});

beforeEach(async () => {
    relayed = [];
    policies = new Set(['cloud_transcription', 'call_transcription', 'voice_note_transcription']);
    consent = 'ok';
    fileOk = true;
    quota = new SttQuota({ secondsPerUserHour: 5, secondsPerOrgHour: 100 });
    transcription = enabledMistral();
    keysJson = JSON.stringify({ mistral: 'sk-test' });
    relayError = null;
    server = await startUserApp([[
        '/api/orgs/:orgId/ai/transcription',
        createAiTranscriptionRouter({
            loadOrg: async () => ({ aiConfig: { transcription }, keysJson }),
            isAllowed: async (_o, _u, f) => policies.has(f),
            callConsent: async () => consent,
            canReadFile: async () => fileOk,
            canConfigureAi: async (u) => u === A,
            relay: async (input) => {
                if (relayError) throw relayError;
                relayed.push(input);
                return 'bonjour';
            },
            quota,
        }),
    ]]);
});

afterEach(() => server.close());

const url = (q: string) => `${server.url}/api/orgs/${ORG}/ai/transcription/transcribe?${q}`;
const CALL = 'usage=calls&threadId=t1&transcriptId=tr1&provider=mistral&lang=fr';
const NOTE = 'usage=voiceNotes&fileId=f1&provider=mistral';

async function post(q: string, body: Uint8Array = silentWav(1), user = M, type = 'audio/wav') {
    const res = await fetch(url(q), { method: 'POST', headers: { 'x-test-user': user, 'content-type': type }, body });
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
}

describe('POST /transcribe', () => {
    test('appel accepté : relayé avec la clé, le modèle par défaut et la langue', async () => {
        const r = await post(CALL);
        expect(r).toEqual({ status: 200, body: { text: 'bonjour' } });
        expect(relayed).toHaveLength(1);
        expect(relayed[0]).toMatchObject({ provider: 'mistral', apiKey: 'sk-test', model: 'voxtral-mini-latest', lang: 'fr' });
    });

    test('modèle choisi : permis seulement s\'il est dans la liste de l\'admin', async () => {
        expect((await post(`${CALL}&model=voxtral-small`)).status).toBe(200);
        expect(relayed[relayed.length - 1]?.model).toBe('voxtral-small');
        expect(await post(`${CALL}&model=whisper-hors-liste`)).toMatchObject({ status: 403, body: { error: 'stt_not_allowed' } });
    });

    test('fournisseur non cloud (local, custom) : jamais relayé', async () => {
        for (const p of ['local', 'custom', 'gateway']) {
            expect((await post(CALL.replace('provider=mistral', `provider=${p}`))).status).toBe(403);
        }
        expect(relayed).toHaveLength(0);
    });

    test('fournisseur désactivé, sans clé ou sans accord de l\'admin : refusé', async () => {
        transcription = { providers: { mistral: { ...enabledMistral().providers.mistral, enabled: false } } };
        expect((await post(CALL)).status).toBe(403);
        transcription = enabledMistral();
        keysJson = null;
        expect((await post(CALL)).status).toBe(403);
        keysJson = JSON.stringify({ mistral: 'sk-test' });
        transcription = { providers: { mistral: { ...enabledMistral().providers.mistral, acceptedCloud: false } } };
        expect((await post(CALL)).status).toBe(403);
        expect(relayed).toHaveLength(0);
    });

    test('usage non permis : vocaux en cloud refusés par défaut', async () => {
        const m = { ...enabledMistral().providers.mistral } as Record<string, unknown>;
        delete m.uses;
        transcription = { providers: { mistral: m } };
        expect((await post(CALL)).status).toBe(200);
        expect(await post(NOTE)).toMatchObject({ status: 403, body: { error: 'stt_not_allowed' } });
    });

    test('politiques : cloud_transcription, puis celle de l\'usage', async () => {
        policies.delete('cloud_transcription');
        expect(await post(CALL)).toMatchObject({ status: 403, body: { error: 'feature_not_allowed' } });
        policies.add('cloud_transcription');
        policies.delete('call_transcription');
        expect(await post(CALL)).toMatchObject({ status: 403, body: { error: 'feature_not_allowed' } });
        policies.delete('voice_note_transcription');
        expect((await post(NOTE)).status).toBe(403);
        expect(relayed).toHaveLength(0);
    });

    test('appel : accord, participation et transcription active exigés', async () => {
        consent = 'consent_required';
        expect(await post(CALL)).toMatchObject({ status: 403, body: { error: 'consent_required' } });
        consent = 'forbidden';
        expect((await post(CALL)).status).toBe(403);
        consent = 'not_active';
        expect((await post(CALL)).status).toBe(409);
        consent = 'not_found';
        expect((await post(CALL)).status).toBe(404);
        expect(relayed).toHaveLength(0);
    });

    test('vocal : droit de lecture du fichier exigé', async () => {
        fileOk = false;
        expect(await post(NOTE)).toMatchObject({ status: 403, body: { error: 'forbidden' } });
        fileOk = true;
        expect((await post(NOTE)).status).toBe(200);
    });

    test('audio : WAV PCM 16 bits mono 16 kHz seulement', async () => {
        const stereo = silentWav(1);
        new DataView(stereo.buffer).setUint16(22, 2, true);
        expect(await post(CALL, stereo)).toMatchObject({ status: 400, body: { error: 'stt_bad_audio' } });
        expect((await post(CALL, new TextEncoder().encode('pas du son'))).status).toBe(400);
        expect((await post(CALL, silentWav(1), M, 'application/octet-stream')).status).toBe(400);
        expect(relayed).toHaveLength(0);
    });

    test('quota en secondes d\'audio par personne', async () => {
        expect((await post(CALL, silentWav(3))).status).toBe(200);
        expect(await post(CALL, silentWav(3))).toMatchObject({ status: 429, body: { error: 'stt_quota' } });
        expect(relayed).toHaveLength(1);
    });

    test('paramètres invalides : 400', async () => {
        expect((await post('usage=calls&provider=mistral')).status).toBe(400);
        expect((await post(`${CALL}&extra=1`)).status).toBe(400);
        expect((await post(CALL.replace('lang=fr', 'lang=fra'))).status).toBe(400);
    });

    test('erreur du fournisseur : code seulement', async () => {
        relayError = new SttRelayError('stt_unreachable');
        expect(await post(CALL)).toEqual({ status: 504, body: { error: 'stt_unreachable' } });
    });
});

describe('administration', () => {
    test('test-provider et usage réservés à ORG_AI', async () => {
        const headers = (u: string) => ({ 'x-test-user': u, 'content-type': 'application/json' });
        const base = `${server.url}/api/orgs/${ORG}/ai/transcription`;
        const t = await fetch(`${base}/test-provider`, { method: 'POST', headers: headers(M), body: JSON.stringify({ provider: 'mistral' }) });
        expect(t.status).toBe(403);
        const ok = await fetch(`${base}/test-provider`, { method: 'POST', headers: headers(A), body: JSON.stringify({ provider: 'mistral', apiKey: 'sk-new' }) });
        expect(ok.status).toBe(200);
        expect(relayed[relayed.length - 1]).toMatchObject({ apiKey: 'sk-new', model: 'voxtral-mini-latest' });
        expect((await fetch(`${base}/usage`, { headers: headers(M) })).status).toBe(403);
        expect((await fetch(`${base}/usage`, { headers: headers(A) })).status).toBe(200);
    });
});
