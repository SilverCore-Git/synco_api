import { z } from 'zod';
import { folderNameSchema } from '@/validators/index.js';

/**
 * Transcription des appels vocaux : contrat d'API (L19a, vibe/features/CALL_TRANSCRIPTION_FEATURE.md §4).
 *
 * Fichier sans import de la base : constantes, schémas de corps et codes d'erreur, partagés par le service, le
 * routeur et les tests. Le serveur ne voit jamais d'audio ni le clair d'un segment : `ciphertext` est un `gcm1:`
 * (AES-256-GCM sous `TrK`, dérivée de la ThreadKey) qu'il ne peut pas ouvrir.
 */

/** Au plus 200 personnes par transcription (aucune ligne par membre de l'org, §4.6). */
export const PARTICIPANT_MAX = 200;
/** Au plus 20 000 segments temporaires par transcription (§4.6). */
export const SEGMENT_MAX = 20_000;
/** Taille d'un segment chiffré : 6 Kio au plus (§4.6). */
export const SEGMENT_CIPHERTEXT_MAX = 6 * 1024;
/** Segments par page de lecture (§4.5). */
export const SEGMENT_PAGE = 500;
/** Arrêt automatique d'un appel transcrit (§4.1). */
export const AUTO_STOP_MS = 4 * 60 * 60 * 1000;
/** Bail de finalisation (§4.7) : 5 minutes, renouvelable. */
export const LEASE_MS = 5 * 60 * 1000;
/** Segments d'une transcription jamais finalisée : purgés au bout de 30 jours (§4.7, confirmé le 2026-12-15). */
export const UNFINALIZED_RETENTION_DAYS = 30;
/** Transcriptions listées par page dans l'onglet « Précédentes ». */
export const LIST_PAGE = 50;

export type TranscriptStatus = 'active' | 'finalizing' | 'done' | 'lost';
export type ConsentValue = 'pending' | 'accepted' | 'refused';

/** Noms des fichiers du dossier (§4.7) : l'API vérifie leur présence avant de poser les droits. */
export const INFO_FILE_NAME = "Informations de l'appel.md";
export const MERGED_FILE_NAME = 'Transcription complète.md';
export const SPEAKER_FILE_PREFIX = 'Transcription — ';
/** Dossier racine des transcriptions dans l'espace du salon ; le dossier de l'appel est sous `<salon>` sous cette racine (§4.7). */
export const ROOT_FOLDER_NAME = "Transcriptions d'appels";
/** Informations + fusionnée + un fichier par personne transcrite. */
export const FOLDER_FILES_MAX = 2 + PARTICIPANT_MAX;

/**
 * Droits posés par l'API sur le dossier (§4.7, G10). Clés du `PERMISSION_REGISTRY` redéfinissables sur un dossier
 * (`FOLDER_PERMISSION_KEYS`) : lecture et écriture pour les participants (supprimer son fichier ou le dossier entier
 * suppose FILE_DELETE), refus de tout pour chaque rôle de l'org.
 */
export const PARTICIPANT_ALLOW_KEYS = ['VIEW', 'READ', 'WRITE', 'UPLOAD', 'FILE_DELETE'] as const;
export const ROLE_DENY_KEYS = ['VIEW', 'READ', 'WRITE', 'UPLOAD', 'FILE_ORGANIZE', 'FILE_DELETE', 'SHARE'] as const;
/** Rôles refusés au plus (une org n'a que quelques dizaines de rôles ; borne de sécurité). */
export const ROLE_MAX = 1000;

export type TranscriptErrorCode =
    | 'invalid_body'
    | 'forbidden'
    | 'not_found'
    | 'feature_not_allowed'
    | 'thread_not_vocal'
    | 'thread_not_encrypted'
    | 'thread_no_space'
    | 'thread_key_missing'
    | 'transcription_active'
    | 'transcription_not_active'
    | 'transcription_not_paused'
    | 'transcription_paused'
    | 'transcription_not_finalizing'
    | 'consent_required'
    | 'speaker_mismatch'
    | 'not_in_call'
    | 'participant_limit'
    | 'segment_limit'
    | 'segment_exists'
    | 'key_rotation_required'
    | 'key_rotated'
    | 'lease_held'
    | 'lease_expired'
    | 'not_finalizer'
    | 'folder_invalid'
    | 'folder_incomplete'
    | 'segments_purged';

export const TRANSCRIPT_ERROR_STATUS: Readonly<Record<TranscriptErrorCode, number>> = {
    invalid_body: 400,
    forbidden: 403,
    not_found: 404,
    feature_not_allowed: 403,
    thread_not_vocal: 409,
    thread_not_encrypted: 409,
    thread_no_space: 409,
    thread_key_missing: 409,
    transcription_active: 409,
    transcription_not_active: 409,
    transcription_not_paused: 409,
    transcription_paused: 409,
    transcription_not_finalizing: 409,
    consent_required: 403,
    speaker_mismatch: 403,
    not_in_call: 403,
    participant_limit: 409,
    segment_limit: 409,
    segment_exists: 409,
    key_rotation_required: 409,
    key_rotated: 409,
    lease_held: 409,
    lease_expired: 409,
    not_finalizer: 403,
    folder_invalid: 409,
    folder_incomplete: 409,
    segments_purged: 410,
};

const keyVersion = z.number().int().min(1).max(1_000_000);

export const startBodySchema = z.object({ keyVersion }).strict();

export const consentBodySchema = z
    .object({ accepted: z.boolean().optional(), deviceUnable: z.boolean().optional() })
    .strict()
    .refine((b) => b.accepted !== undefined || b.deviceUnable !== undefined);

export const presenceBodySchema = z.object({ present: z.boolean() }).strict();

/**
 * Segment définitif : `gcm1:` + base64 (ou base64url). `speakerUserId` est accepté (il figure dans l'AAD côté app)
 * mais seulement s'il vaut l'appelant : l'API impose `speakerUserId = utilisateur authentifié`.
 */
export const segmentBodySchema = z
    .object({
        seq: z.number().int().min(0).max(1_000_000),
        keyVersion,
        ciphertext: z.string().min(8).max(SEGMENT_CIPHERTEXT_MAX).regex(/^gcm1:[A-Za-z0-9+/_=-]+$/),
        speakerUserId: z.string().min(1).max(128).optional(),
    })
    .strict();

/**
 * `POST /:id/folder` : le finaliseur demande à l'API de créer le dossier de l'appel (droits posés dès sa création).
 * `name` suit la validation de `createFolderSchema` ; ignoré si le dossier existe déjà (reprise).
 */
export const folderBodySchema = z.object({ parentId: z.string().min(1).max(64), name: folderNameSchema, keyVersion }).strict();

export const finalizeBodySchema = z.object({ folderId: z.string().min(1).max(64), keyVersion }).strict();

export const segmentsQuerySchema = z.object({
    after: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(SEGMENT_PAGE).optional(),
});

export const listQuerySchema = z.object({
    before: z.string().datetime().optional(),
});

/** Événement socket `voc:transcription` (démarrage, arrêt, pause et reprise, accords et refus, présence, fin). */
export interface TranscriptionEvent {
    type: 'started' | 'stopped' | 'paused' | 'resumed' | 'consent' | 'presence' | 'finalizing' | 'done';
    orgId: string;
    threadId: string;
    transcriptId: string;
    status: TranscriptStatus;
    userId?: string;
    consent?: ConsentValue;
    deviceUnable?: boolean;
    present?: boolean;
    folderId?: string | null;
    /** Transcription active mise en pause (aucun appareil ne capte). */
    paused?: boolean;
}
