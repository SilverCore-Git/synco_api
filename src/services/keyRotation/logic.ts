/**
 * Règles pures de la rotation des clés (docs/plan/14 §4.2, §4.4) : sans base, rejouées par les vecteurs
 * `writeCases` et `commitCases` de `tests/vectors/ai-runtime/key-rotation.json`.
 */

export type WriteVerdict = 'ok' | 'key_rotation_required' | 'key_rotated' | 'invalid_body';

/** Entier de version valide : ≥ 1 et sûr. `undefined` / `null` : champ absent (ancien client). */
export function parseKeyVersion(value: unknown): { ok: true; version: number | null } | { ok: false } {
    if (value === undefined || value === null) return { ok: true, version: null };
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return { ok: false };
    return { ok: true, version: value };
}

/**
 * Règle de l'API pour toute écriture sous la clé d'un salon ou d'un espace (14 §4.2). `keyVersion` est la
 * valeur BRUTE envoyée par le client (absent = ancien client).
 */
export function writeVerdict(input: { current: number; pending: boolean; keyVersion: unknown }): WriteVerdict {
    const parsed = parseKeyVersion(input.keyVersion);
    if (!parsed.ok) return 'invalid_body';
    if (input.pending) return 'key_rotation_required';
    if (parsed.version === null) return input.current === 1 ? 'ok' : 'key_rotated';
    return parsed.version === input.current ? 'ok' : 'key_rotated';
}

export type CommitVerdict = { ok: true; written: string[] } | { ok: false; error: 'rotation_incomplete' };

/**
 * Complétude du commit (14 §4.4) : chaque membre actuel qui a une clé publique a une copie ; les copies
 * destinées à un non-membre (retiré pendant la préparation) sont écartées. `written` : les copies gardées,
 * dans l'ordre reçu, sans doublon.
 */
export function commitPlan(input: { members: string[]; withoutPublicKey: string[]; copies: string[] }): CommitVerdict {
    const noKey = new Set(input.withoutPublicKey);
    const needed = input.members.filter((m) => !noKey.has(m));
    const copies = new Set(input.copies);
    if (needed.some((m) => !copies.has(m))) return { ok: false, error: 'rotation_incomplete' };
    const keep = new Set(needed);
    const written = [...new Set(input.copies)].filter((c) => keep.has(c));
    return { ok: true, written };
}

/** Maillon `skc1` : forme seulement (l'API ne peut pas l'ouvrir), 85 caractères exactement. */
export const CHAIN_PATTERN = /^skc1\.[A-Za-z0-9_-]{80}$/;

/** Ressource dont on évalue l'accès actuel, en lot (PC119). `spaceMembers` : `null` pour un salon de l'accueil. */
export type AccessResource =
    | { kind: 'thread'; isPrivate: boolean; threadMembers: string[]; spaceMembers: string[] | null }
    | { kind: 'space'; spaceMembers: string[] };

/**
 * Accès actuel d'un utilisateur, même règle que `requireThreadAccess` / `requireSpaceAccess` (utils/access.ts) : membre de
 * l'org ; le propriétaire de l'org passe partout ; salon privé → membre explicite ; salon d'espace → membre du salon ou de
 * l'espace ; espace → membre de l'espace. Destinataires d'une rotation = détenteurs ∩ accès actuel.
 */
export function currentAccess(userId: string, r: AccessResource & { orgMembers: Set<string>; orgOwnerId: string | null }): boolean {
    if (!r.orgMembers.has(userId)) return false;
    if (r.orgOwnerId === userId) return true;
    if (r.kind === 'space') return r.spaceMembers.includes(userId);
    const inThread = r.threadMembers.includes(userId);
    if (r.isPrivate) return inThread;
    if (r.spaceMembers !== null) return inThread || r.spaceMembers.includes(userId);
    return true;
}
