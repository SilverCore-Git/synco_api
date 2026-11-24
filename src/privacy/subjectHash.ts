import { createHash } from 'node:crypto';

/**
 * Empreinte d'un compte effacé (R2, C2 §9 point 9) : SHA-256 hexadécimal de
 * `synco-deleted-subject:v1:<userId>`. Ni sel ni clé : le keyguard, qui ne connaît que les `sub`
 * Keycloak, doit pouvoir la recalculer pour reconnaître les comptes à purger, et le script de
 * rejeu la recalcule sur les comptes d'une base restaurée.
 *
 * L'identifiant est un UUID Keycloak (122 bits aléatoires) : l'empreinte ne se retourne pas par
 * force brute. Elle ne protège pas contre quelqu'un qui connaît déjà l'identifiant et veut savoir si
 * le compte a été effacé (voir la note du catalogue `privacy.tombstones`).
 *
 * Format partagé avec synco_keyguard (`src/tombstones.ts`) : toute modification casse la purge du
 * keyguard ; le vecteur `tests/vectors/privacy/tombstones.json` est rejoué des deux côtés.
 */
export const SUBJECT_HASH_PREFIX = 'synco-deleted-subject:v1:';

export function subjectHash(userId: string): string {
    return createHash('sha256').update(SUBJECT_HASH_PREFIX + userId, 'utf8').digest('hex');
}

/** 64 caractères hexadécimaux minuscules. */
export const SUBJECT_HASH_RE = /^[0-9a-f]{64}$/;
