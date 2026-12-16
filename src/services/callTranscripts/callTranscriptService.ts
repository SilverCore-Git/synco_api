import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import type { AccessResult } from '@/utils/access.js';
import type { WriteGuard } from '@/services/keyRotation/keyRotationService.js';
import {
    AUTO_STOP_MS,
    FOLDER_FILES_MAX,
    INFO_FILE_NAME,
    LEASE_MS,
    LIST_PAGE,
    MERGED_FILE_NAME,
    PARTICIPANT_ALLOW_KEYS,
    ROOT_FOLDER_NAME,
    PARTICIPANT_MAX,
    ROLE_DENY_KEYS,
    ROLE_MAX,
    SEGMENT_MAX,
    SEGMENT_PAGE,
    SPEAKER_FILE_PREFIX,
    startBodySchema,
    type ConsentValue,
    type TranscriptErrorCode,
    type TranscriptStatus,
    type TranscriptionEvent,
} from './callTranscriptContract.js';

/**
 * Transcription des appels vocaux (L19a, CALL_TRANSCRIPTION_FEATURE.md §4). Chacun transcrit SA voix sur son
 * appareil ; l'API ne voit ni audio ni clair : elle tient l'état (qui transcrit, qui a accepté), les segments
 * chiffrés TEMPORAIRES, le bail de finalisation et les droits du dossier final.
 *
 * Règles communes :
 *   - toute écriture sous la clé du salon (démarrer, écrire un segment, finaliser) passe par la garde de rotation
 *     (`guardThreadWriteTx`, 409 `key_rotation_required` / `key_rotated`), DANS la transaction de l'écriture ;
 *   - `speakerUserId` est toujours l'utilisateur authentifié ;
 *   - aucune ligne ni boucle par membre de l'org : tout est borné par transcription (≤ 200 participants,
 *     ≤ 20 000 segments) et par rôle de l'org pour les droits du dossier ;
 *   - aucune requête SQL brute (verrous et conditions par `updateMany`).
 */

/** Sous-ensemble de la base (client Prisma, transaction, ou base en mémoire des tests). */
export type TranscriptDb = Pick<
    Db,
    'callTranscript' | 'callTranscriptParticipant' | 'callTranscriptSegment' | 'thread' | 'threadKey' | 'workSpace' | 'folder' | 'storedFile' | 'folderPermission' | 'role'
>;

export interface TranscriptDeps {
    db(): Promise<Db>;
    now(): Date;
    requireThreadAccess(userId: string, threadId: string): Promise<AccessResult>;
    /** Politique d'org `call_transcription` (ouverte par défaut) : autorisée pour cet utilisateur ? */
    isFeatureAllowed(db: Db, orgId: string, userId: string): Promise<boolean>;
    /** Garde de rotation, sous la transaction de l'écriture (`guardThreadWriteTx`). */
    guardThreadWriteTx(db: TranscriptDb, threadId: string, keyVersion: unknown): Promise<WriteGuard>;
    /** Participants de la salle LiveKit (identités), `null` si le serveur d'appel ne répond pas. */
    roomParticipants(threadId: string): Promise<string[] | null>;
    /**
     * LiveKit confirme que cette identité est DANS la salle de l'appel (faux si le serveur d'appel ne répond pas : jamais
     * d'inscription sans preuve). Seule cette preuve inscrit un participant (revue I2) : un jeton, un consentement ou une
     * présence déclarée ne suffisent pas.
     */
    isInRoom(threadId: string, userId: string): Promise<boolean>;
    /** Diffuse `voc:transcription` aux personnes données (au plus 200). */
    notify(userIds: string[], event: TranscriptionEvent): void;
    /** Vide le cache de droits de ces personnes et prévient l'espace (le dossier vient d'être verrouillé). */
    afterRightsChanged(userIds: string[], spaceId: string | null, folderId: string): void;
}

export type TxResult<T> = { ok: true; value: T } | { ok: false; code: TranscriptErrorCode };
const ok = <T>(value: T): TxResult<T> => ({ ok: true, value });
const err = <T = never>(code: TranscriptErrorCode): TxResult<T> => ({ ok: false, code });

/** Refus levé depuis une transaction : annule toute écriture. */
class Refusal extends Error {
    constructor(public readonly code: TranscriptErrorCode) {
        super(code);
    }
}

const isUniqueViolation = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'P2002';

// ───────────────────────── Lecture du salon et accès ─────────────────────────

interface ThreadCtx {
    id: string;
    orgId: string;
    workspaceId: string | null;
    ownerId: string | null;
    type: string;
    isOwner: boolean;
    canManage: boolean;
}

/** Le salon, son org (celle de l'URL, jamais celle du client) et les droits de l'appelant ; `null` : 404 ou 403. */
async function authorize(deps: TranscriptDeps, db: TranscriptDb, userId: string, orgId: string, threadId: string): Promise<TxResult<ThreadCtx>> {
    const t = await db.thread.findUnique({ where: { id: threadId }, select: { id: true, type: true, organizationId: true, workspaceId: true, ownerId: true } });
    if (!t) return err('not_found');
    let threadOrg: string | null = t.organizationId;
    if (!threadOrg && t.workspaceId) threadOrg = (await db.workSpace.findUnique({ where: { id: t.workspaceId }, select: { orgId: true } }))?.orgId ?? null;
    // Le salon d'une autre org ressemble à un salon inexistant : jamais de confirmation d'existence.
    if (!threadOrg || threadOrg !== orgId) return err('not_found');
    const access = await deps.requireThreadAccess(userId, threadId);
    if (!access.ok) return err('forbidden');
    const perm = access.perm;
    return ok({
        id: t.id,
        orgId,
        workspaceId: t.workspaceId,
        ownerId: t.ownerId,
        type: t.type,
        isOwner: perm.isOwner,
        canManage: perm.isOwner || t.ownerId === userId || !!perm.permissions['THREAD_MANAGE'],
    });
}

async function loadTranscript(db: TranscriptDb, ctx: ThreadCtx, transcriptId: string) {
    return db.callTranscript.findFirst({ where: { id: transcriptId, threadId: ctx.id, orgId: ctx.orgId } });
}

type TranscriptRow = NonNullable<Awaited<ReturnType<typeof loadTranscript>>>;

async function participantOf(db: TranscriptDb, transcriptId: string, userId: string) {
    return db.callTranscriptParticipant.findFirst({ where: { transcriptId, userId } });
}

/** Ligne du participant (créée au besoin, dans la limite de 200) ; `present` le marque de nouveau présent. */
async function ensureParticipant(db: TranscriptDb, transcriptId: string, userId: string, now: Date, present: boolean) {
    const existing = await participantOf(db, transcriptId, userId);
    if (existing) {
        if (present && existing.lastLeftAt !== null) {
            await db.callTranscriptParticipant.updateMany({ where: { id: existing.id }, data: { lastLeftAt: null } });
            return { ...existing, lastLeftAt: null };
        }
        return existing;
    }
    if ((await db.callTranscriptParticipant.count({ where: { transcriptId } })) >= PARTICIPANT_MAX) return null;
    try {
        return await db.callTranscriptParticipant.create({ data: { transcriptId, userId, firstJoinedAt: now, consent: 'pending' } });
    } catch (e) {
        if (isUniqueViolation(e)) return participantOf(db, transcriptId, userId); // deux arrivées simultanées
        throw e;
    }
}

/**
 * Inscription (ou retour) d'un participant : exige que LiveKit confirme sa présence dans la salle. Une ligne déjà là et
 * encore présente n'est pas une inscription (un finaliseur parti de la salle garde sa ligne et son bail).
 * `null` : refus (`not_in_call`), sinon la ligne, `undefined` : limite de 200 atteinte.
 */
async function enrollIfInRoom(deps: TranscriptDeps, db: TranscriptDb, t: Pick<TranscriptRow, 'id' | 'threadId'>, userId: string, now: Date) {
    const existing = await participantOf(db, t.id, userId);
    if (!(existing && existing.lastLeftAt === null) && !(await deps.isInRoom(t.threadId, userId))) return null;
    return (await ensureParticipant(db, t.id, userId, now, true)) ?? undefined;
}

/**
 * Destinataires d'un évènement : les participants encore présents (au plus 200) et l'auteur du démarrage, À CONDITION
 * d'avoir encore la clé du salon (un membre retiré du salon, même auteur du démarrage, ne reçoit plus rien : revue M1).
 */
async function audience(db: TranscriptDb, t: Pick<TranscriptRow, 'id' | 'startedBy' | 'threadId'>): Promise<string[]> {
    const rows = await db.callTranscriptParticipant.findMany({ where: { transcriptId: t.id, lastLeftAt: null }, select: { userId: true }, take: PARTICIPANT_MAX });
    const candidates = [...new Set([t.startedBy, ...rows.map((r) => r.userId)])];
    const holders = await db.threadKey.findMany({ where: { threadId: t.threadId, userId: { in: candidates } }, select: { userId: true } });
    const keep = new Set(holders.map((h) => h.userId));
    return candidates.filter((u) => keep.has(u));
}

const eventOf = (t: Pick<TranscriptRow, 'id' | 'orgId' | 'threadId' | 'status' | 'folderId' | 'pausedAt'>, type: TranscriptionEvent['type'], extra: Partial<TranscriptionEvent> = {}): TranscriptionEvent =>
    ({ type, orgId: t.orgId, threadId: t.threadId, transcriptId: t.id, status: t.status as TranscriptStatus, folderId: t.folderId, paused: isPaused(t), ...extra });

/** En pause : seulement une transcription active (l'arrêt efface la pause). */
const isPaused = (t: Pick<TranscriptRow, 'status' | 'pausedAt'>): boolean => t.status === 'active' && !!t.pausedAt;

const publicState = (t: TranscriptRow) => ({
    transcriptId: t.id,
    status: t.status as TranscriptStatus,
    startedBy: t.startedBy,
    startedAt: t.startedAt.toISOString(),
    endedAt: t.endedAt ? t.endedAt.toISOString() : null,
    endedBy: t.endedBy,
    folderId: t.status === 'done' ? t.folderId : null,
    paused: isPaused(t),
});

// ───────────────────────── 4.1 Démarrage, arrêt, état ─────────────────────────

/** `POST /call-transcriptions` : crée la transcription active du salon (une seule : 409 `transcription_active`). */
export async function startTranscription(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; body: unknown }) {
    const body = startBodySchema.safeParse(input.body);
    if (!body.success) return err<ReturnType<typeof publicState>>('invalid_body');
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<ReturnType<typeof publicState>>(ctx.code);
    if (ctx.value.type !== 'vocal') return err<ReturnType<typeof publicState>>('thread_not_vocal');
    // Le dossier final vit dans les fichiers de l'espace du salon : un salon d'organisation sans espace n'en a pas, la
    // transcription ne serait jamais finalisable (revue M9).
    if (!ctx.value.workspaceId) return err<ReturnType<typeof publicState>>('thread_no_space');
    if (!(await deps.isFeatureAllowed(db, input.orgId, input.userId))) return err<ReturnType<typeof publicState>>('feature_not_allowed');

    // Salon sans ThreadKey : pas de transcription. Sans copie de la clé chez l'auteur : il ne pourrait pas chiffrer.
    const mine = await db.threadKey.findFirst({ where: { threadId: input.threadId, userId: input.userId }, select: { id: true } });
    if (!mine) {
        const any = await db.threadKey.count({ where: { threadId: input.threadId } });
        return err<ReturnType<typeof publicState>>(any > 0 ? 'thread_key_missing' : 'thread_not_encrypted');
    }

    const now = deps.now();
    // Le démarreur est inscrit s'il est dans la salle (sinon il le sera par sa présence, une fois entré dans l'appel).
    const starterInRoom = await deps.isInRoom(input.threadId, input.userId);
    try {
        const created = await db.$transaction(async (tx) => {
            const guard = await deps.guardThreadWriteTx(tx, input.threadId, body.data.keyVersion);
            if (!guard.ok) throw new Refusal(guard.error);
            const row = await tx.callTranscript.create({
                data: { orgId: input.orgId, threadId: input.threadId, livekitRoom: input.threadId, startedBy: input.userId, startedAt: now, status: 'active', activeKey: input.threadId },
            });
            if (starterInRoom) await tx.callTranscriptParticipant.create({ data: { transcriptId: row.id, userId: input.userId, firstJoinedAt: now, consent: 'pending' } });
            return row;
        });
        // Les personnes déjà dans la salle voient la carte d'accord ; les autres la verront avec le jeton.
        const room = (await deps.roomParticipants(input.threadId)) ?? [];
        deps.notify([...new Set([input.userId, ...room])].slice(0, PARTICIPANT_MAX), eventOf(created, 'started'));
        return ok(publicState(created));
    } catch (e) {
        if (e instanceof Refusal) return err<ReturnType<typeof publicState>>(e.code);
        if (isUniqueViolation(e)) return err<ReturnType<typeof publicState>>('transcription_active');
        throw e;
    }
}

/** Choix du finaliseur à l'arrêt (§4.7) : l'auteur s'il est là, sinon le dernier arrivé parmi les présents qui ont la ThreadKey. */
async function pickFinalizer(db: TranscriptDb, t: TranscriptRow): Promise<string | null> {
    const present = await db.callTranscriptParticipant.findMany({ where: { transcriptId: t.id, lastLeftAt: null }, select: { userId: true, firstJoinedAt: true }, take: PARTICIPANT_MAX });
    if (present.length === 0) return null;
    const holders = await db.threadKey.findMany({ where: { threadId: t.threadId, userId: { in: present.map((p) => p.userId) } }, select: { userId: true } });
    const can = new Set(holders.map((h) => h.userId));
    if (can.has(t.startedBy) && present.some((p) => p.userId === t.startedBy)) return t.startedBy;
    const sorted = present.filter((p) => can.has(p.userId)).sort((a, b) => b.firstJoinedAt.getTime() - a.firstJoinedAt.getTime());
    return sorted[0]?.userId ?? null;
}

/**
 * Passe une transcription ACTIVE en `finalizing` (arrêt volontaire ou automatique) et confie le bail. Conditionnée
 * par `status = 'active'` : deux arrêts simultanés n'en font qu'un.
 */
export async function endTranscription(deps: TranscriptDeps, db: TranscriptDb, t: TranscriptRow, endedBy: string | null): Promise<boolean> {
    const now = deps.now();
    const done = await db.callTranscript.updateMany({
        where: { id: t.id, status: 'active' },
        data: { status: 'finalizing', activeKey: null, endedAt: now, endedBy, pausedAt: null },
    });
    if (done.count === 0) return false;
    const finalizer = await pickFinalizer(db, t);
    if (finalizer) {
        await db.callTranscript.updateMany({ where: { id: t.id, status: 'finalizing' }, data: { finalizerUserId: finalizer, finalizerLeaseUntil: new Date(now.getTime() + LEASE_MS) } });
    }
    const fresh = await db.callTranscript.findFirst({ where: { id: t.id } });
    if (fresh) deps.notify(await audience(db, fresh), eventOf(fresh, 'stopped', { userId: endedBy ?? undefined }));
    return true;
}

/** `POST /:id/stop` : celui qui a démarré, ou un gestionnaire du salon. N'est PAS une écriture gardée (un arrêt ne doit jamais être bloqué par une rotation). */
export async function stopTranscription(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<ReturnType<typeof publicState>>(ctx.code);
    const t = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!t) return err<ReturnType<typeof publicState>>('not_found');
    if (t.startedBy !== input.userId && !ctx.value.canManage) return err<ReturnType<typeof publicState>>('forbidden');
    if (t.status !== 'active') return err<ReturnType<typeof publicState>>('transcription_not_active');
    if (!(await endTranscription(deps, db, t, input.userId))) return err<ReturnType<typeof publicState>>('transcription_not_active');
    const fresh = await db.callTranscript.findFirst({ where: { id: t.id } });
    return ok(publicState(fresh ?? t));
}

/**
 * `POST /:id/pause` et `POST /:id/resume` : mêmes droits que l'arrêt (auteur du démarrage ou gestionnaire du salon).
 * La transcription reste ACTIVE (le salon reste occupé, les accords tiennent) : chaque appareil coupe ou relance sa
 * capture à l'évènement. Les phrases déjà dites avant la pause, encore en route, restent acceptées. Conditionnée par
 * l'état courant : deux pauses simultanées n'en font qu'une.
 */
export async function setPaused(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string; paused: boolean }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<ReturnType<typeof publicState>>(ctx.code);
    const t = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!t) return err<ReturnType<typeof publicState>>('not_found');
    if (t.startedBy !== input.userId && !ctx.value.canManage) return err<ReturnType<typeof publicState>>('forbidden');
    if (t.status !== 'active') return err<ReturnType<typeof publicState>>('transcription_not_active');
    const changed = await db.callTranscript.updateMany({
        where: { id: t.id, status: 'active', pausedAt: input.paused ? null : { not: null } },
        data: { pausedAt: input.paused ? deps.now() : null },
    });
    if (changed.count === 0) return err<ReturnType<typeof publicState>>(input.paused ? 'transcription_paused' : 'transcription_not_paused');
    const fresh = (await db.callTranscript.findFirst({ where: { id: t.id } })) ?? t;
    deps.notify(await audience(db, fresh), eventOf(fresh, input.paused ? 'paused' : 'resumed', { userId: input.userId }));
    return ok(publicState(fresh));
}

/** `GET /:id` : l'état et les participants (consentement, présence), pour la bande, les pastilles et le fichier d'informations. */
export async function getTranscriptState(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<never>(ctx.code);
    const t = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!t) return err<never>('not_found');
    const me = await participantOf(db, t.id, input.userId);
    if (!me) return err<never>('forbidden');
    const rows = await db.callTranscriptParticipant.findMany({ where: { transcriptId: t.id }, orderBy: [{ firstJoinedAt: 'asc' }], take: PARTICIPANT_MAX });
    return ok({
        ...publicState(t),
        segmentCount: t.segmentCount,
        finalizerUserId: t.finalizerUserId,
        finalizerLeaseUntil: t.finalizerLeaseUntil ? t.finalizerLeaseUntil.toISOString() : null,
        participants: rows.map((p) => ({
            userId: p.userId,
            consent: p.consent as ConsentValue,
            deviceUnable: p.deviceUnable,
            present: p.lastLeftAt === null,
            firstJoinedAt: p.firstJoinedAt.toISOString(),
            lastLeftAt: p.lastLeftAt ? p.lastLeftAt.toISOString() : null,
        })),
    });
}

/** `GET /` : les transcriptions du salon dont l'appelant est participant (onglet « Précédentes », « transcription perdue » comprise). */
export async function listTranscripts(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; before?: string }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<never>(ctx.code);
    const rows = await db.callTranscript.findMany({
        where: { threadId: ctx.value.id, orgId: input.orgId, ...(input.before ? { startedAt: { lt: new Date(input.before) } } : {}) },
        orderBy: [{ startedAt: 'desc' }],
        take: LIST_PAGE + 1,
    });
    const page = rows.slice(0, LIST_PAGE);
    const mine = page.length
        ? await db.callTranscriptParticipant.findMany({ where: { transcriptId: { in: page.map((r) => r.id) }, userId: input.userId }, select: { transcriptId: true } })
        : [];
    const mineIds = new Set(mine.map((m) => m.transcriptId));
    const visible = page.filter((r) => mineIds.has(r.id));
    return ok({
        transcripts: visible.map((t) => ({ ...publicState(t), lost: t.status === 'lost' })),
        next: rows.length > LIST_PAGE ? page[page.length - 1]!.startedAt.toISOString() : null,
    });
}

/**
 * État renvoyé avec le jeton LiveKit (§4.1) : un arrivant voit la transcription AVANT que son micro soit capté. Le jeton
 * INFORME seulement, il n'inscrit personne : être participant (lire les segments, recevoir le dossier, prendre le bail)
 * suppose d'être dans la salle, ce que LiveKit confirme à la présence ou au consentement (revue I2). Une transcription en
 * cours de finalisation n'est rendue qu'à un ancien participant (il peut reprendre le bail). Jamais d'erreur : l'appel ne
 * dépend pas de la transcription.
 */
export async function transcriptionForToken(deps: TranscriptDeps, input: { userId: string; threadId: string }) {
    const db = await deps.db();
    const active = await db.callTranscript.findFirst({ where: { threadId: input.threadId, status: 'active' } });
    if (active) {
        const me = await participantOf(db, active.id, input.userId);
        const full = !me && (await db.callTranscriptParticipant.count({ where: { transcriptId: active.id } })) >= PARTICIPANT_MAX;
        return { transcriptId: active.id, status: 'active' as const, paused: !!active.pausedAt, startedBy: active.startedBy, startedAt: active.startedAt.toISOString(), consent: (me?.consent ?? 'pending') as ConsentValue, participantLimitReached: full };
    }
    const finalizing = await db.callTranscript.findFirst({ where: { threadId: input.threadId, status: 'finalizing' }, orderBy: [{ startedAt: 'desc' }] });
    if (finalizing) {
        const me = await participantOf(db, finalizing.id, input.userId);
        if (me) return { transcriptId: finalizing.id, status: 'finalizing' as const, paused: false, startedBy: finalizing.startedBy, startedAt: finalizing.startedAt.toISOString(), consent: me.consent as ConsentValue, participantLimitReached: false };
    }
    return null;
}

// ───────────────────────── 4.2 Consentement, présence ─────────────────────────

/** `POST /:id/consent` : accord ou refus de transcrire SA voix (valable pour cet appel), et signal « appareil incapable ». */
export async function setConsent(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string; accepted?: boolean; deviceUnable?: boolean }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<never>(ctx.code);
    const t = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!t) return err<never>('not_found');
    if (t.status !== 'active') return err<never>('transcription_not_active');
    const me = await enrollIfInRoom(deps, db, t, input.userId, deps.now());
    if (me === null) return err<never>('not_in_call');
    if (me === undefined) return err<never>('participant_limit');
    const data: Record<string, unknown> = {};
    if (input.accepted !== undefined) {
        data.consent = input.accepted ? 'accepted' : 'refused';
        data.consentAt = deps.now();
        // Un refus (ou une reprise) remet le signal d'appareil à zéro : il est renvoyé par l'appareil au besoin.
        if (!input.accepted) data.deviceUnable = false;
    }
    if (input.deviceUnable !== undefined) data.deviceUnable = input.deviceUnable;
    await db.callTranscriptParticipant.updateMany({ where: { id: me.id }, data });
    const next = (await participantOf(db, t.id, input.userId))!;
    deps.notify(await audience(db, t), eventOf(t, 'consent', { userId: input.userId, consent: next.consent as ConsentValue, deviceUnable: next.deviceUnable }));
    return ok({ consent: next.consent as ConsentValue, deviceUnable: next.deviceUnable });
}

/** `POST /:id/presence` : arrivée ou départ. Le départ du dernier participant arrête la transcription (§4.1). */
export async function setPresence(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string; present: boolean }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<never>(ctx.code);
    const t = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!t) return err<never>('not_found');
    const now = deps.now();
    if (input.present) {
        if (t.status !== 'active') return err<never>('transcription_not_active');
        const me = await enrollIfInRoom(deps, db, t, input.userId, now);
        if (me === null) return err<never>('not_in_call');
        if (me === undefined) return err<never>('participant_limit');
        deps.notify(await audience(db, t), eventOf(t, 'presence', { userId: input.userId, present: true, consent: me.consent as ConsentValue }));
        return ok({ stopped: false });
    }
    const me = await participantOf(db, t.id, input.userId);
    if (!me) return err<never>('not_found');
    await db.callTranscriptParticipant.updateMany({ where: { id: me.id }, data: { lastLeftAt: now } });
    let stopped = false;
    if (t.status === 'active') {
        const stillThere = await db.callTranscriptParticipant.count({ where: { transcriptId: t.id, lastLeftAt: null } });
        if (stillThere === 0) stopped = await endTranscription(deps, db, t, null);
        else deps.notify(await audience(db, t), eventOf(t, 'presence', { userId: input.userId, present: false }));
    }
    return ok({ stopped });
}

// ───────────────────────── 4.4, 4.6 Segments ─────────────────────────

/**
 * `POST /:id/segments` : une phrase définitive chiffrée (les brouillons ne passent jamais ici). Gardes : accès au
 * salon, `speakerUserId` = appelant, consentement de l'orateur (`403 consent_required`), rotation des clés.
 */
export async function postSegment(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string; seq: number; keyVersion: number; ciphertext: string; speakerUserId?: string }) {
    if (input.speakerUserId !== undefined && input.speakerUserId !== input.userId) return err<{ duplicate: boolean }>('speaker_mismatch');
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<{ duplicate: boolean }>(ctx.code);
    try {
        await db.$transaction(async (tx) => {
            const guard = await deps.guardThreadWriteTx(tx, input.threadId, input.keyVersion);
            if (!guard.ok) throw new Refusal(guard.error);
            const t = await tx.callTranscript.findFirst({ where: { id: input.transcriptId, threadId: input.threadId, orgId: input.orgId } });
            if (!t) throw new Refusal('not_found');
            if (t.status !== 'active') throw new Refusal('transcription_not_active');
            const me = await participantOf(tx, t.id, input.userId);
            if (!me) throw new Refusal('forbidden');
            if (me.consent !== 'accepted') throw new Refusal('consent_required');
            const bumped = await tx.callTranscript.updateMany({ where: { id: t.id, segmentCount: { lt: SEGMENT_MAX } }, data: { segmentCount: { increment: 1 } } });
            if (bumped.count === 0) throw new Refusal('segment_limit');
            await tx.callTranscriptSegment.create({
                data: { transcriptId: t.id, seq: input.seq, speakerUserId: input.userId, keyVersion: input.keyVersion, ciphertext: input.ciphertext },
            });
        });
        return ok({ duplicate: false });
    } catch (e) {
        if (e instanceof Refusal) return err<{ duplicate: boolean }>(e.code);
        if (isUniqueViolation(e)) {
            // Même segment renvoyé (nouvel essai après une coupure) : sans effet ; autre contenu pour le même `seq` : refus.
            const existing = await db.callTranscriptSegment.findFirst({ where: { transcriptId: input.transcriptId, speakerUserId: input.userId, seq: input.seq } });
            if (existing && existing.ciphertext === input.ciphertext && existing.keyVersion === input.keyVersion) return ok({ duplicate: true });
            return err<{ duplicate: boolean }>('segment_exists');
        }
        throw e;
    }
}

/** `GET /:id/segments` : lecture paginée (500) réservée aux participants, pour les arrivants en cours d'appel et la finalisation. */
export async function listSegments(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string; after?: number; limit?: number }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<never>(ctx.code);
    const t = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!t) return err<never>('not_found');
    if (!(await participantOf(db, t.id, input.userId))) return err<never>('forbidden');
    // Terminée (segments supprimés à la finalisation) ou perdue (purgés après 30 jours) : plus rien à lire.
    if (t.status === 'done' || t.status === 'lost') return err<never>('segments_purged');
    const limit = Math.min(input.limit ?? SEGMENT_PAGE, SEGMENT_PAGE);
    const rows = await db.callTranscriptSegment.findMany({
        where: { transcriptId: t.id, ...(input.after !== undefined ? { id: { gt: input.after } } : {}) },
        orderBy: [{ id: 'asc' }],
        take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return ok({
        segments: page.map((s) => ({ id: s.id, seq: s.seq, speakerUserId: s.speakerUserId, keyVersion: s.keyVersion, ciphertext: s.ciphertext, createdAt: s.createdAt.toISOString() })),
        next: rows.length > limit ? page[page.length - 1]!.id : null,
    });
}

// ───────────────────────── 4.7 Bail et finalisation ─────────────────────────

/**
 * `POST /:id/finalizer` : prend ou renouvelle le bail de finalisation (5 min). Réservé aux participants qui ont la
 * ThreadKey (ils peuvent déchiffrer). Le bail d'un autre, encore valide, refuse (`409 lease_held`) ; un bail vide ou
 * expiré (personne n'était connecté, appareil parti) revient au premier qui le demande.
 */
export async function claimFinalizer(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<never>(ctx.code);
    const t = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!t) return err<never>('not_found');
    if (!(await participantOf(db, t.id, input.userId))) return err<never>('forbidden');
    if (t.status !== 'finalizing') return err<never>('transcription_not_finalizing');
    if (!(await db.threadKey.findFirst({ where: { threadId: t.threadId, userId: input.userId }, select: { id: true } }))) return err<never>('thread_key_missing');
    const now = deps.now();
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    const won = await db.callTranscript.updateMany({
        where: {
            id: t.id,
            status: 'finalizing',
            OR: [{ finalizerUserId: input.userId }, { finalizerLeaseUntil: null }, { finalizerLeaseUntil: { lt: now } }],
        },
        data: { finalizerUserId: input.userId, finalizerLeaseUntil: leaseUntil },
    });
    if (won.count === 0) return err<never>('lease_held');
    return ok({ leaseUntil: leaseUntil.toISOString(), segmentCount: t.segmentCount });
}

/** Course perdue entre deux créations du dossier : l'autre l'a emporté, la reprise relit `pendingFolderId`. */
class FolderRace extends Error {}

/**
 * Droits du dossier de l'appel (§4.7, G10), posés par l'API : lecture, écriture et suppression pour toutes les personnes
 * présentes pendant la transcription qui ont la clé du salon (accord, refus ou sans réponse) ; refus de tout pour chaque
 * rôle de l'org. Remplace toute ligne déjà posée sur ce dossier (idempotent). Renvoie les personnes autorisées.
 */
async function applyFolderRights(tx: TranscriptDb, p: { folderId: string; orgId: string; threadId: string; transcriptId: string }): Promise<string[]> {
    const participants = await tx.callTranscriptParticipant.findMany({ where: { transcriptId: p.transcriptId }, select: { userId: true }, take: PARTICIPANT_MAX });
    const holders = await tx.threadKey.findMany({ where: { threadId: p.threadId, userId: { in: participants.map((x) => x.userId) } }, select: { userId: true } });
    const allowed = [...new Set(holders.map((h) => h.userId))];
    const roles = await tx.role.findMany({ where: { orgId: p.orgId }, select: { id: true }, take: ROLE_MAX });
    const rows = [
        ...roles.flatMap((r) => ROLE_DENY_KEYS.map((permission) => ({ folderId: p.folderId, roleId: r.id, userId: null, permission, value: 'DENY' }))),
        ...allowed.flatMap((userId) => PARTICIPANT_ALLOW_KEYS.map((permission) => ({ folderId: p.folderId, roleId: null, userId, permission, value: 'ALLOW' }))),
    ];
    await tx.folderPermission.deleteMany({ where: { folderId: p.folderId } });
    if (rows.length) await tx.folderPermission.createMany({ data: rows });
    return allowed;
}

/** Le bail est-il celui de l'appelant, et valide ? (`null` : oui, sinon le refus.) */
function leaseRefusal(t: Pick<TranscriptRow, 'status' | 'finalizerUserId' | 'finalizerLeaseUntil'>, userId: string, now: Date): TranscriptErrorCode | null {
    if (t.status !== 'finalizing') return 'transcription_not_finalizing';
    if (t.finalizerUserId !== userId) return 'not_finalizer';
    if (!t.finalizerLeaseUntil || t.finalizerLeaseUntil.getTime() <= now.getTime()) return 'lease_expired';
    return null;
}

/**
 * `POST /:id/folder` : l'API crée le dossier de l'appel POUR le finaliseur (bail valide, transcription en finalisation) et
 * pose IMMÉDIATEMENT ses droits (participants ALLOW, rôles DENY) : aucun fichier chiffré sous la clé du salon n'existe un
 * instant sous les droits de l'espace (revue I1). Le dossier est enregistré (`pendingFolderId`) : une reprise (nouvelle
 * clé après rotation, appareil relancé) retrouve le MÊME dossier (200, `name` ignoré) ; seul ce dossier reçoit des
 * fichiers marqués du `threadId`. Écriture sous la clé du salon : gardée comme un message, dans la transaction.
 */
export async function createTranscriptFolder(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string; parentId: string; name: string; keyVersion: number }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<{ folderId: string; created: boolean }>(ctx.code);
    const pre = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!pre) return err<{ folderId: string; created: boolean }>('not_found');
    if (!(await participantOf(db, pre.id, input.userId))) return err<{ folderId: string; created: boolean }>('forbidden');
    const now = deps.now();
    const refusal = leaseRefusal(pre, input.userId, now);
    if (refusal) return err<{ folderId: string; created: boolean }>(refusal);
    const workspaceId = ctx.value.workspaceId;
    if (!workspaceId) return err<{ folderId: string; created: boolean }>('folder_invalid');

    let allowed: string[] = [];
    try {
        const out = await db.$transaction(async (tx) => {
            const guard = await deps.guardThreadWriteTx(tx, input.threadId, input.keyVersion);
            if (!guard.ok) throw new Refusal(guard.error);
            const t = await tx.callTranscript.findFirst({ where: { id: pre.id, threadId: input.threadId, orgId: input.orgId } });
            if (!t) throw new Refusal('not_found');
            const lease = leaseRefusal(t, input.userId, now);
            if (lease) throw new Refusal(lease);
            if (t.pendingFolderId) {
                const existing = await tx.folder.findFirst({ where: { id: t.pendingFolderId, orgId: input.orgId, workspaceId }, select: { id: true } });
                if (existing) return { folderId: existing.id, created: false };
            }
            await checkFolderParent(tx, input.orgId, workspaceId, input.parentId);
            const folder = await tx.folder.create({ data: { name: input.name, workspaceId, parentId: input.parentId, ownerId: input.userId, orgId: input.orgId } });
            allowed = await applyFolderRights(tx, { folderId: folder.id, orgId: input.orgId, threadId: input.threadId, transcriptId: t.id });
            const claimed = await tx.callTranscript.updateMany({
                where: { id: t.id, status: 'finalizing', finalizerUserId: input.userId, finalizerLeaseUntil: { gt: now }, pendingFolderId: t.pendingFolderId ?? null },
                data: { pendingFolderId: folder.id },
            });
            if (claimed.count === 0) throw new FolderRace();
            return { folderId: folder.id, created: true };
        });
        if (out.created) deps.afterRightsChanged(allowed, workspaceId, out.folderId);
        return ok(out);
    } catch (e) {
        if (e instanceof Refusal) return err<{ folderId: string; created: boolean }>(e.code);
        if (e instanceof FolderRace) {
            const again = await loadTranscript(db, ctx.value, input.transcriptId);
            if (again?.pendingFolderId && !leaseRefusal(again, input.userId, deps.now())) return ok({ folderId: again.pendingFolderId, created: false });
            return err<{ folderId: string; created: boolean }>('lease_expired');
        }
        throw e;
    }
}

/**
 * Le dossier parent doit être, dans l'espace du salon, le dossier `<salon>` placé sous le dossier racine
 * `Transcriptions d'appels` (lui-même à la racine de l'espace) : le dossier de l'appel ne se range pas n'importe où (§4.7, revue M9).
 */
async function checkFolderParent(tx: TranscriptDb, orgId: string, workspaceId: string, parentId: string): Promise<void> {
    const parent = await tx.folder.findFirst({ where: { id: parentId, orgId, workspaceId }, select: { id: true, parentId: true } });
    if (!parent || parent.parentId === null) throw new Refusal('folder_invalid');
    const root = await tx.folder.findFirst({ where: { id: parent.parentId, orgId, workspaceId }, select: { parentId: true, name: true } });
    if (!root || root.parentId !== null || root.name !== ROOT_FOLDER_NAME) throw new Refusal('folder_invalid');
}

/**
 * `POST /:id/finalize` : l'appareil finaliseur a écrit le dossier créé par l'API (`pendingFolderId`, droits déjà posés) ;
 * l'API vérifie son contenu, resynchronise les droits (participants : lecture et écriture ; tous les rôles : refus), passe
 * en `done` et supprime les segments temporaires. Écriture sous la clé du salon : gardée comme un message, dans la même
 * transaction.
 */
export async function finalizeTranscript(deps: TranscriptDeps, input: { userId: string; orgId: string; threadId: string; transcriptId: string; folderId: string; keyVersion: number }) {
    const db = await deps.db();
    const ctx = await authorize(deps, db, input.userId, input.orgId, input.threadId);
    if (!ctx.ok) return err<never>(ctx.code);
    const pre = await loadTranscript(db, ctx.value, input.transcriptId);
    if (!pre) return err<never>('not_found');
    if (!(await participantOf(db, pre.id, input.userId))) return err<never>('forbidden');
    if (pre.status !== 'finalizing') return err<never>('transcription_not_finalizing');
    if (pre.finalizerUserId !== input.userId) return err<never>('not_finalizer');
    const now = deps.now();
    if (!pre.finalizerLeaseUntil || pre.finalizerLeaseUntil.getTime() <= now.getTime()) return err<never>('lease_expired');

    let allowed: string[] = [];
    try {
        const result = await db.$transaction(async (tx) => {
            const guard = await deps.guardThreadWriteTx(tx, input.threadId, input.keyVersion);
            if (!guard.ok) throw new Refusal(guard.error);

            // Le dossier : CELUI que l'API a créé pour ce finaliseur, dans l'espace du salon, vide de tout autre usage.
            if (!pre.pendingFolderId || pre.pendingFolderId !== input.folderId) throw new Refusal('folder_invalid');
            const folder = await tx.folder.findFirst({ where: { id: input.folderId, orgId: input.orgId } });
            if (!folder || folder.workspaceId !== ctx.value.workspaceId || folder.parentId === null || folder.ownerId !== input.userId) throw new Refusal('folder_invalid');
            if ((await tx.callTranscript.count({ where: { folderId: folder.id } })) > 0) throw new Refusal('folder_invalid');
            if ((await tx.folder.count({ where: { parentId: folder.id } })) > 0) throw new Refusal('folder_invalid');

            // Le contenu : informations + fusionnée + un fichier par personne, tous chiffrés sous la clé COURANTE du salon.
            const files = await tx.storedFile.findMany({
                where: { folderId: folder.id },
                select: { id: true, ownerId: true, threadId: true, keyVersion: true, originalName: true },
                take: FOLDER_FILES_MAX + 1,
            });
            if (files.length > FOLDER_FILES_MAX) throw new Refusal('folder_invalid');
            for (const f of files) {
                if (f.ownerId !== input.userId || f.threadId !== input.threadId || f.keyVersion !== guard.version) throw new Refusal('folder_invalid');
                if (f.originalName !== INFO_FILE_NAME && f.originalName !== MERGED_FILE_NAME && !f.originalName.startsWith(SPEAKER_FILE_PREFIX)) throw new Refusal('folder_invalid');
            }
            const names = new Set(files.map((f) => f.originalName));
            if (!names.has(INFO_FILE_NAME) || !names.has(MERGED_FILE_NAME)) throw new Refusal('folder_incomplete');

            // Droits : déjà posés à la création ; resynchronisés ici (un membre retiré en cours d'appel n'a plus de ThreadKey,
            // donc plus de droit).
            allowed = await applyFolderRights(tx, { folderId: folder.id, orgId: input.orgId, threadId: input.threadId, transcriptId: pre.id });

            // Fin de vie du temporaire : le bail est repris sous la transaction (un autre appareil a pu le prendre).
            const moved = await tx.callTranscript.updateMany({
                where: { id: pre.id, status: 'finalizing', finalizerUserId: input.userId, finalizerLeaseUntil: { gt: now }, pendingFolderId: folder.id },
                data: { status: 'done', folderId: folder.id, pendingFolderId: null, finalizerLeaseUntil: null },
            });
            if (moved.count === 0) throw new Refusal('lease_expired');
            await tx.callTranscriptSegment.deleteMany({ where: { transcriptId: pre.id } });
            return folder.id;
        });
        const fresh = (await db.callTranscript.findFirst({ where: { id: pre.id } })) ?? pre;
        deps.afterRightsChanged(allowed, ctx.value.workspaceId, result);
        deps.notify(await audience(db, fresh), eventOf(fresh, 'done'));
        return ok({ transcriptId: pre.id, folderId: result, participants: allowed.length });
    } catch (e) {
        if (e instanceof Refusal) return err<never>(e.code);
        throw e;
    }
}

// ───────────────────────── 4.9 Retrait d'un membre, entretien ─────────────────────────

/**
 * Un membre retiré d'un salon (ou de son espace, ou de l'org) perd le droit sur les dossiers de transcription de ces
 * salons. Il reste dans la liste des participants (ce qui précède son départ), sans plus d'accès. Borné par salons.
 */
export async function revokeTranscriptAccess(db: Pick<Db, 'callTranscript' | 'callTranscriptParticipant' | 'folderPermission'>, threadIds: string[], userIds: string[]): Promise<number> {
    if (threadIds.length === 0 || userIds.length === 0) return 0;
    let removed = 0;
    for (let i = 0; i < threadIds.length; i += 500) {
        const chunk = threadIds.slice(i, i + 500);
        // Un membre retiré n'est plus « présent » dans une transcription en cours : il ne reçoit plus ses évènements et
        // ne compte plus pour le départ du dernier participant.
        await markLeft(db, { threadId: { in: chunk } }, userIds);
        const folders = await db.callTranscript.findMany({
            where: { threadId: { in: chunk }, OR: [{ folderId: { not: null } }, { pendingFolderId: { not: null } }] },
            select: { folderId: true, pendingFolderId: true },
            take: 5000,
        });
        const folderIds = folders.flatMap((f) => [f.folderId, f.pendingFolderId]).filter((id): id is string => !!id);
        if (folderIds.length === 0) continue;
        removed += (await db.folderPermission.deleteMany({ where: { folderId: { in: folderIds }, userId: { in: userIds } } })).count;
    }
    return removed;
}

/** Marque ces personnes parties des transcriptions en cours (active ou finalisation) qui répondent à `where`. */
async function markLeft(db: Pick<Db, 'callTranscript' | 'callTranscriptParticipant'>, where: Record<string, unknown>, userIds: string[]): Promise<void> {
    const live = await db.callTranscript.findMany({ where: { ...where, status: { in: ['active', 'finalizing'] } }, select: { id: true }, take: 5000 });
    if (live.length === 0) return;
    await db.callTranscriptParticipant.updateMany({ where: { transcriptId: { in: live.map((t) => t.id) }, userId: { in: userIds }, lastLeftAt: null }, data: { lastLeftAt: new Date() } });
}

/** Départ d'une org : les dossiers de transcription de CETTE org auxquels la personne a participé (jamais une ligne par membre de l'org). */
export async function revokeTranscriptAccessInOrg(db: Pick<Db, 'callTranscript' | 'callTranscriptParticipant' | 'folderPermission'>, orgId: string, userId: string): Promise<number> {
    const mine = await db.callTranscriptParticipant.findMany({ where: { userId }, select: { transcriptId: true }, take: 5000 });
    if (mine.length === 0) return 0;
    await markLeft(db, { orgId, id: { in: mine.map((m) => m.transcriptId) } }, [userId]);
    let removed = 0;
    for (let i = 0; i < mine.length; i += 500) {
        const folders = await db.callTranscript.findMany({
            where: { id: { in: mine.slice(i, i + 500).map((m) => m.transcriptId) }, orgId, OR: [{ folderId: { not: null } }, { pendingFolderId: { not: null } }] },
            select: { folderId: true, pendingFolderId: true },
        });
        const folderIds = folders.flatMap((f) => [f.folderId, f.pendingFolderId]).filter((id): id is string => !!id);
        if (folderIds.length) removed += (await db.folderPermission.deleteMany({ where: { folderId: { in: folderIds }, userId } })).count;
    }
    return removed;
}

/**
 * Entretien périodique (toutes les 5 min) : arrête les transcriptions actives de plus de 4 h, et celles dont la
 * salle LiveKit est vide (plus personne : un départ non signalé). Un serveur d'appel muet n'arrête rien (jamais
 * d'arrêt sur une panne). Borné par lots.
 */
export async function sweepActiveTranscripts(deps: TranscriptDeps, batch = 100): Promise<number> {
    const db = await deps.db();
    const now = deps.now();
    const active = await db.callTranscript.findMany({ where: { status: 'active' }, orderBy: [{ startedAt: 'asc' }], take: batch });
    let stopped = 0;
    for (const t of active) {
        const tooLong = now.getTime() - t.startedAt.getTime() >= AUTO_STOP_MS;
        let emptyRoom = false;
        if (!tooLong && now.getTime() - t.startedAt.getTime() > 2 * 60 * 1000) {
            const room = await deps.roomParticipants(t.threadId);
            emptyRoom = room !== null && room.length === 0;
        }
        if ((tooLong || emptyRoom) && (await endTranscription(deps, db, t, null))) stopped++;
    }
    return stopped;
}
