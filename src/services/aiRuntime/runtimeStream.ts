import type { Server as HttpServer } from 'http';
import type { Server as HttpsServer } from 'https';
import type { RuntimeStreamEvent } from './runtimeStreamEvents.js';

/**
 * Flux de notifications API → runtime (04-canal-interne.md §6).
 *
 * PROPRIÉTÉ : L02 remplit l'implémentation (serveur `ws` sur le serveur HTTP de l'API, une connexion
 * par runtime, ping 25 s, présence). Les NOMS et SIGNATURES exportés sont gelés : index.ts appelle
 * `attachRuntimeStream`, L03 appelle `notifyRuntime`.
 *
 * État socle : rien n'est attaché (aucune mise à niveau WebSocket acceptée, la requête retombe sur
 * le routeur Express de /api/runtime/v1, fermé par défaut) et aucune notification n'est délivrée.
 */

export type RuntimeStreamEventType = RuntimeStreamEvent['type'];

/** Attache la mise à niveau `GET /api/runtime/v1/stream` au serveur HTTP(S) de l'API. Appelé une fois par index.ts. */
export function attachRuntimeStream(_server: HttpServer | HttpsServer): void {
    // Socle : volontairement vide.
}

/**
 * Envoie une notification au runtime s'il est connecté. Renvoie `true` si la trame a été écrite
 * sur une connexion ouverte. Jamais bloquant, jamais d'exception : une notification n'est qu'un
 * réveil (le runtime relit l'état à la reconnexion, 04 §6).
 */
export function notifyRuntime(_runtimeId: string, _event: RuntimeStreamEvent): boolean {
    return false;
}

/** Le runtime a-t-il une connexion de flux ouverte sur cette instance ? (présence, `online`). */
export function isRuntimeOnline(_runtimeId: string): boolean {
    return false;
}
