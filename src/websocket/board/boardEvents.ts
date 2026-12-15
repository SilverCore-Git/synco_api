/**
 * Crochets appelés par les services quand l'accès change (retrait d'un membre, rotation de clé, suppression du
 * fichier) : les tableaux concernés évincent qui a perdu l'accès et renouvellent leur session. Jamais bloquants
 * ni levants : un échec ici n'empêche pas l'opération d'origine (la revérification périodique rattrape).
 */
import { io } from '@/websocket/ws.js';
import { boardHub } from './instance.js';
import { applyBoardClose, applyBoardRenewals } from './boardRelay.js';

export async function revokeBoardAccess(userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    try {
        applyBoardRenewals(io, boardHub, await boardHub.revalidate(userIds));
    } catch (error) {
        console.error('[Board] revérification après retrait non faite :', error instanceof Error ? error.message : 'erreur');
    }
}

export function renewBoardKeys(kind: 'space' | 'thread', ref: string): void {
    try {
        applyBoardRenewals(io, boardHub, boardHub.renewForContainer(kind, ref));
    } catch (error) {
        console.error('[Board] renouvellement après rotation non fait :', error instanceof Error ? error.message : 'erreur');
    }
}

export function closeBoard(fileId: string): void {
    try {
        applyBoardClose(io, fileId, boardHub.close(fileId));
    } catch (error) {
        console.error('[Board] fermeture non faite :', error instanceof Error ? error.message : 'erreur');
    }
}
