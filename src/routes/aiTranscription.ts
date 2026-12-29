import express, { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { isFeatureAllowed } from '@/services/aiRuntime/featurePolicy.js';
import type { PolicyFeature } from '@/services/aiRuntime/featurePolicyContract.js';
import {
    isSttCloudProvider, normalizeSttConfig, parseSttKeys, resolveSttModel, sttUnusable,
    STT_CLOUD_PROVIDER_IDS, type SttCloudProviderId, type SttUsage,
} from '@/services/ai/transcription/sttConfig.js';
import {
    checkWav, MAX_WAV_BYTES, relayTranscription, silentWav, sttQuota, SttRelayError, type SttQuota,
} from '@/services/ai/transcription/sttRelay.js';

/**
 * Transcription par un fournisseur cloud de l'org (TRANSCRIPTION_PROVIDERS_FEATURE.md §5), montée sous
 * `/api/orgs/:orgId/ai/transcription`, derrière le contrôle d'appartenance d'`aiChat.ts`.
 *
 *   POST /transcribe?usage=calls&threadId&transcriptId&provider&model?&lang?     corps : WAV PCM 16 bits mono 16 kHz
 *   POST /transcribe?usage=voiceNotes&fileId&provider&model?&lang?               → { text }
 *   POST /test-provider { provider, apiKey?, model? }    (ORG_AI) → { ok: true } : une vraie transcription d'1 s de silence
 *   GET  /usage                                          (ORG_AI) → { seconds, limit, resetsAt } sur l'heure en cours
 *
 * Refus de `/transcribe`, dans cet ordre : paramètres (`400 stt_bad_request`), fournisseur non cloud ou inutilisable pour
 * cet usage (`403 stt_not_allowed`), politiques `cloud_transcription` puis `call_transcription` / `voice_note_transcription`
 * (`403 feature_not_allowed`), appel : transcription active, participant, accord donné (`403 consent_required`) ;
 * vocal : droit de lecture du fichier de cette org (`403 forbidden`) ; audio (`400 stt_bad_audio`), quota (`429 stt_quota`),
 * fournisseur (`502`/`504`). L'audio et le texte ne sont jamais écrits ni journalisés : codes seulement.
 */

const ID = z.string().min(1).max(64).regex(/^[\w-]+$/);
const LANG = z.string().regex(/^[a-z]{2}$/);

const transcribeQuery = z.discriminatedUnion('usage', [
    z.object({ usage: z.literal('calls'), threadId: ID, transcriptId: ID, provider: z.string(), model: z.string().max(200).optional(), lang: LANG.optional() }).strict(),
    z.object({ usage: z.literal('voiceNotes'), fileId: ID, provider: z.string(), model: z.string().max(200).optional(), lang: LANG.optional() }).strict(),
]);

const testBody = z.object({
    provider: z.string().refine(isSttCloudProvider),
    apiKey: z.string().trim().min(1).max(4096).refine((k) => !/[\r\n]/.test(k)).optional(),
    model: z.string().trim().min(1).max(200).optional(),
}).strict();

interface OrgStt {
    aiConfig: unknown;
    keysJson: string | null;
}

export interface AiTranscriptionDeps {
    loadOrg: (orgId: string) => Promise<OrgStt | null>;
    isAllowed: (orgId: string, userId: string, feature: PolicyFeature) => Promise<boolean>;
    /** Appel : transcription active du salon, l'appelant y participe et a accepté. */
    callConsent: (orgId: string, threadId: string, transcriptId: string, userId: string) => Promise<'ok' | 'not_found' | 'not_active' | 'forbidden' | 'consent_required'>;
    /** Vocal : fichier de CETTE org, lisible par l'appelant. */
    canReadFile: (orgId: string, fileId: string, userId: string) => Promise<boolean>;
    canConfigureAi: (userId: string, orgId: string) => Promise<boolean>;
    relay: typeof relayTranscription;
    quota: SttQuota;
}

const defaultDeps: AiTranscriptionDeps = {
    loadOrg: async (orgId) => {
        const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { activeModules: true, transcriptionKeys: true } });
        if (!org) return null;
        const modules = org.activeModules as Record<string, unknown> | null;
        return { aiConfig: modules && typeof modules === 'object' ? modules.aiConfig : undefined, keysJson: org.transcriptionKeys };
    },
    isAllowed: async (orgId, userId, feature) => (await isFeatureAllowed(prisma, orgId, userId, feature)).allowed,
    callConsent: async (orgId, threadId, transcriptId, userId) => {
        const t = await prisma.callTranscript.findFirst({ where: { id: transcriptId, threadId, orgId }, select: { id: true, status: true } });
        if (!t) return 'not_found';
        if (t.status !== 'active') return 'not_active';
        const me = await prisma.callTranscriptParticipant.findUnique({ where: { transcriptId_userId: { transcriptId: t.id, userId } }, select: { consent: true } });
        if (!me) return 'forbidden';
        return me.consent === 'accepted' ? 'ok' : 'consent_required';
    },
    canReadFile: async (orgId, fileId, userId) => {
        try {
            // Chargés à la demande : `FileManager` ouvre la socket temps réel à l'import.
            const [{ fileManager }, { canAccessStoredFile }] = await Promise.all([import('@/cdn/FileManager.js'), import('@/cdn/fileAccess.js')]);
            const file = await fileManager.getMetadata(fileId);
            return file.orgId === orgId && (await canAccessStoredFile(userId, file, 'READ'));
        } catch {
            return false;
        }
    },
    canConfigureAi: async (userId, orgId) => {
        const perm = await getPermission(userId, { orgId });
        return !!perm && (perm.isOwner || perm.permissions['ORG_AI'] === true);
    },
    relay: relayTranscription,
    quota: sttQuota,
};

const USAGE_POLICY: Record<SttUsage, PolicyFeature> = { calls: 'call_transcription', voiceNotes: 'voice_note_transcription' };

const RELAY_STATUS: Record<string, number> = {
    stt_unreachable: 504, stt_key_rejected: 502, stt_rejected: 502, stt_provider_error: 502, stt_rate_limited: 429,
};

const fail = (res: Response, status: number, error: string) => { res.status(status).json({ error }); };

export function createAiTranscriptionRouter(overrides: Partial<AiTranscriptionDeps> = {}): Router {
    const deps: AiTranscriptionDeps = { ...defaultDeps, ...overrides };
    const router = Router({ mergeParams: true });

    router.post('/transcribe', express.raw({ type: 'audio/wav', limit: MAX_WAV_BYTES }), async (req: Request, res: Response) => {
        try {
            const orgId = String(req.params.orgId);
            const userId = req.user!.sub;
            const q = transcribeQuery.safeParse(req.query);
            if (!q.success) return fail(res, 400, 'stt_bad_request');
            const { usage, provider } = q.data;
            if (!isSttCloudProvider(provider)) return fail(res, 403, 'stt_not_allowed');

            const org = await deps.loadOrg(orgId);
            if (!org) return fail(res, 404, 'not_found');
            const cfg = normalizeSttConfig((org.aiConfig as { transcription?: unknown } | undefined)?.transcription);
            const keys = parseSttKeys(org.keysJson);
            if (!(await deps.isAllowed(orgId, userId, 'cloud_transcription'))) return fail(res, 403, 'feature_not_allowed');
            if (sttUnusable(cfg, provider, usage, true, keys) !== null) return fail(res, 403, 'stt_not_allowed');
            const model = resolveSttModel(cfg.providers[provider], q.data.model);
            if (!model) return fail(res, 403, 'stt_not_allowed');
            if (!(await deps.isAllowed(orgId, userId, USAGE_POLICY[usage]))) return fail(res, 403, 'feature_not_allowed');

            if (q.data.usage === 'calls') {
                const c = await deps.callConsent(orgId, q.data.threadId, q.data.transcriptId, userId);
                if (c === 'not_found') return fail(res, 404, 'not_found');
                if (c === 'not_active') return fail(res, 409, 'transcription_not_active');
                if (c !== 'ok') return fail(res, 403, c);
            } else if (!(await deps.canReadFile(orgId, q.data.fileId, userId))) {
                return fail(res, 403, 'forbidden');
            }

            const body = req.body;
            if (!Buffer.isBuffer(body)) return fail(res, 400, 'stt_bad_audio');
            const wav = checkWav(body);
            if (!wav.ok) return fail(res, 400, 'stt_bad_audio');
            if (!deps.quota.admit(orgId, userId, wav.seconds)) return fail(res, 429, 'stt_quota');

            const text = await deps.relay({ provider, apiKey: keys[provider]!, model, lang: q.data.lang, wav: body });
            res.json({ text });
        } catch (e) {
            if (e instanceof SttRelayError) return fail(res, RELAY_STATUS[e.code] ?? 502, e.code);
            console.error('[ai-transcription] /transcribe :', e instanceof Error ? e.name : 'erreur');
            fail(res, 500, 'server_error');
        }
    });

    router.post('/test-provider', async (req: Request, res: Response) => {
        try {
            const orgId = String(req.params.orgId);
            if (!(await deps.canConfigureAi(req.user!.sub, orgId))) return fail(res, 403, 'forbidden');
            const b = testBody.safeParse(req.body);
            if (!b.success) return fail(res, 400, 'stt_bad_request');
            const provider = b.data.provider as SttCloudProviderId;
            const org = await deps.loadOrg(orgId);
            if (!org) return fail(res, 404, 'not_found');
            const apiKey = b.data.apiKey ?? parseSttKeys(org.keysJson)[provider];
            if (!apiKey) return fail(res, 400, 'stt_key_missing');
            const cfg = normalizeSttConfig((org.aiConfig as { transcription?: unknown } | undefined)?.transcription);
            const model = b.data.model ?? cfg.providers[provider]?.modelId;
            if (!model) return fail(res, 400, 'stt_bad_request');
            await deps.relay({ provider, apiKey, model, wav: silentWav(1) });
            res.json({ ok: true });
        } catch (e) {
            if (e instanceof SttRelayError) return fail(res, e.code === 'stt_key_rejected' ? 400 : RELAY_STATUS[e.code] ?? 502, e.code);
            console.error('[ai-transcription] /test-provider :', e instanceof Error ? e.name : 'erreur');
            fail(res, 500, 'server_error');
        }
    });

    router.get('/usage', async (req: Request, res: Response) => {
        const orgId = String(req.params.orgId);
        if (!(await deps.canConfigureAi(req.user!.sub, orgId))) return fail(res, 403, 'forbidden');
        const u = deps.quota.orgUsage(orgId);
        res.json({ seconds: u.seconds, limit: u.limit, resetsAt: u.resetsAt ? new Date(u.resetsAt).toISOString() : null, providers: STT_CLOUD_PROVIDER_IDS });
    });

    return router;
}
