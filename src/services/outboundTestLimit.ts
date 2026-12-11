/**
 * Limite de débit des envois « de test » déclenchés par l'agent (test de webhook, rapport e-mail de test) :
 * au plus MAX_TESTS par utilisateur et par fenêtre glissante d'une minute, tous outils confondus.
 * En mémoire (un processus) : suffisant comme garde-fou contre une boucle de l'agent.
 */
export const MAX_TESTS_PER_MINUTE = 5;
const WINDOW_MS = 60_000;
const hits = new Map<string, number[]>();

/** Réserve un créneau ; `false` si l'utilisateur a épuisé le sien. */
export function takeTestSlot(userId: string, now: number = Date.now()): boolean {
    const recent = (hits.get(userId) ?? []).filter(t => now - t < WINDOW_MS);
    if (recent.length >= MAX_TESTS_PER_MINUTE) { hits.set(userId, recent); return false; }
    recent.push(now);
    hits.set(userId, recent);
    // Purge paresseuse : la carte ne grossit pas avec les utilisateurs inactifs.
    if (hits.size > 5000) for (const [k, v] of hits) if (v.every(t => now - t >= WINDOW_MS)) hits.delete(k);
    return true;
}

/** Tests uniquement. */
export function resetTestLimit(): void { hits.clear(); }
