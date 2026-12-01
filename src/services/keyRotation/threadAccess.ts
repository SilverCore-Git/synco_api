/**
 * Réponse du socket `get-thread-access` pour une copie détenue (docs/plan/14 §5.2) : pure, sans base.
 *
 * Un ancien client (sans `v: 2`) qui recevrait K_n l'épinglerait comme version 1 et afficherait « clé remplacée » : sur un salon
 * renouvelé (copie en version ≥ 2) il reçoit `updateRequired` à la place de la clé, JAMAIS K_n. Un client à jour (`v: 2`)
 * reçoit en plus `version`.
 */
export interface HeldThreadKey {
    encryptedKey: string;
    version: number;
    creatorId: string | null;
    commitment: string | null;
    signature: string | null;
    envelopeResetAt: Date | null;
    envelopeDelegationId: string | null;
}

export type ThreadAccessReply =
    | { error: string; updateRequired: true }
    | {
        encryptedKey: string;
        version?: number;
        creatorId: string | null;
        commitment: string | null;
        signature: string | null;
        envelopeResetAt: string | null;
        envelopeDelegationId: string | null;
    };

export function threadAccessReply(held: HeldThreadKey, v: unknown): ThreadAccessReply {
    if (held.version >= 2 && v !== 2) {
        return { error: "Mise à jour de l'application requise pour ouvrir ce salon.", updateRequired: true };
    }
    return {
        encryptedKey: held.encryptedKey,
        // Version de la clé (14 §3.1) : toujours la courante, une seule copie par membre.
        ...(v === 2 ? { version: held.version } : {}),
        // FC4 §2
        creatorId: held.creatorId,
        commitment: held.commitment,
        signature: held.signature,
        // Synco AI (Q21, L03d) : enveloppe rt1 réinitialisée par un humain — une enveloppe épinglée qui disparaît ou change
        // n'est jamais acceptée en silence.
        envelopeResetAt: held.envelopeResetAt?.toISOString() ?? null,
        // Délégation dont le mandat couvre l'enveloppe courante (null : celle de creatorId).
        envelopeDelegationId: held.envelopeDelegationId,
    };
}
