/**
 * Trames du flux de notifications API → runtime (WebSocket sortant `GET /api/runtime/v1/stream`),
 * synco_ai_runtime/docs/plan/04-canal-interne.md §6. Aucune trame ne porte de contenu chiffré.
 *
 * FICHIER GELÉ (socle L02/L03) : L02 émet (`runtimeStream.ts`), L03 appelle `notifyRuntime` avec
 * ces types (bascule, réveil, délégations). Ajouter un type = modifier d'abord 04 §6.
 */

export const RUNTIME_STREAM_PROTOCOL_VERSION = 1;

/** Évènements envoyés par l'API, sans `v` (ajouté à l'émission). `hello` et `ping` sont émis par L02 seul. */
export type RuntimeStreamEvent =
    | { type: 'hello'; orgId: string; serverTime: number }
    | { type: 'conversation.authorized'; sessionId: string; userId: string; authId: string }
    | { type: 'conversation.wake'; sessionId: string; authId: string; reason: 'inbox' | 'decision' | 'keys' }
    | { type: 'conversation.revoked'; sessionId: string; reason: string }
    | { type: 'delegation.updated'; userId: string; delegationId: string }
    | { type: 'delegation.entries_added'; delegationId: string; after: string }
    | {
          type: 'delegation.entries_removed';
          delegationId: string;
          entries: Array<{ kind: 'thread' | 'space' | 'conv' | 'memory'; ref: string; version: number }>;
      }
    | { type: 'delegation.revoked'; userId: string; delegationId: string; reason: string }
    | { type: 'user.revoked'; userId: string; until: number }
    // L03d (00 §6 Q21) : l'enveloppe rt1 d'un salon créé par cette délégation a été réinitialisée par un
    // humain ; le runtime la repose par POST /e2ee/threads/:threadId/key-envelope/repose, signée pour
    // `delegationId` (délégation ACTIVE du délégant vers ce runtime). Ignorée par un runtime
    // qui ne la connaît pas (type inconnu → ignoré, runtime-protocol/src/stream.rs).
    | { type: 'thread.envelope_reset'; threadId: string; userId: string; delegationId: string }
    // L00i (12 §11.4) : fonctionnalité retirée à un utilisateur ; `web_access` en v1, le superviseur ferme le
    // socket `web` de ses workers. Ignorée par un runtime qui ne la connaît pas.
    | { type: 'feature.revoked'; userId: string; feature: 'web_access' }
    | { type: 'runtime.unpaired' }
    | { type: 'ping' };

/** Trames acceptées du runtime (04 §6) ; toute autre trame est ignorée ou ferme la connexion (L02). */
export type RuntimeStreamInbound =
    | { v: 1; type: 'pong' }
    | { v: 1; type: 'presence'; workers: number };
