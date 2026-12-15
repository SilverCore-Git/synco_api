import { z } from 'zod';
import { isGcm1 } from '@/services/aiRuntime/conversationValidation.js';

/**
 * Contrat des tableaux blancs personnels. Titre et scène sont des `gcm1` sous la clé personnelle `WK` : illisibles par
 * l'API, jamais journalisés.
 */

/** 500 tableaux au plus par utilisateur et par org. */
export const WHITEBOARD_MAX_BOARDS = 500;
/**
 * Scène en clair : 20 Mo au plus côté app (`MAX_BOARD_BYTES`), soit ≈ 26,7 M caractères b64 une fois chiffrée.
 * Marge pour le préfixe, le nonce et le tag.
 */
export const WHITEBOARD_SCENE_MAX_CHARS = 28_000_000;
/** Corps JSON accepté par PUT/POST (scène + champs) : le parseur global de l'API s'arrête à 1 Mo. */
export const WHITEBOARD_BODY_LIMIT = '30mb';
/** Titre en clair : 200 caractères, sur 4 octets au pire, chiffré et en b64. */
export const WHITEBOARD_TITLE_MAX_CHARS = 1_200;
export const WHITEBOARD_PAGE_SIZE = 50;

/** Un `boardId` entre dans l'AAD (`wb:<orgId>:<userId>:<boardId>:<champ>`) : UUID v4 tiré par l'appareil. */
export const BOARD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** RSA-OAEP-SHA256 d'une clé de 32 octets : 256 à 512 octets scellés (RSA-2048 à RSA-4096), b64. */
const encryptedKeySchema = z.string().min(200).max(1_400).regex(B64);
const version = z.number().int().min(1).max(1_000_000);
const titleSchema = z.string().max(WHITEBOARD_TITLE_MAX_CHARS).refine(isGcm1);
const sceneSchema = z.string().max(WHITEBOARD_SCENE_MAX_CHARS).refine(isGcm1);

export const whiteboardKeyBodySchema = z.object({ wkVersion: version, encryptedKey: encryptedKeySchema }).strict();
export type WhiteboardKeyBody = z.infer<typeof whiteboardKeyBodySchema>;

export const createBoardBodySchema = z
    .object({ id: z.string().regex(BOARD_ID_PATTERN), wkVersion: version, title: titleSchema, scene: sceneSchema })
    .strict();
export type CreateBoardBody = z.infer<typeof createBoardBodySchema>;

export const putSceneBodySchema = z
    .object({ wkVersion: version, scene: sceneSchema, expectedRevision: z.number().int().min(1) })
    .strict();
export type PutSceneBody = z.infer<typeof putSceneBodySchema>;

export const patchBoardBodySchema = z.object({ wkVersion: version, title: titleSchema }).strict();
export type PatchBoardBody = z.infer<typeof patchBoardBodySchema>;

/** Curseur de la liste : `<updatedAt ISO>|<id>` (tri updatedAt desc, id desc). */
export const boardCursorSchema = z.string().max(80).regex(/^\d{4}-\d\d-\d\dT[\d:.]+Z\|[0-9a-f-]{36}$/);

export type WhiteboardErrorCode =
    | 'forbidden'
    | 'invalid_body'
    | 'not_found'
    | 'key_missing'
    | 'key_exists'
    | 'key_stale'
    | 'board_exists'
    | 'board_changed'
    | 'too_many_boards';

export const WHITEBOARD_ERROR_STATUS: Record<WhiteboardErrorCode, number> = {
    forbidden: 403,
    invalid_body: 400,
    not_found: 404,
    key_missing: 404,
    key_exists: 409,
    key_stale: 409,
    board_exists: 409,
    board_changed: 409,
    too_many_boards: 409,
};
