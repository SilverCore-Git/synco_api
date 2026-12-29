/**
 * Version de l'app exigée par le serveur (E2EE v5, D59).
 *
 * `APP_REQUIRED_VERSION` (x.y.z) : une app plus ancienne, ou qui n'envoie pas sa version (toutes celles d'avant ce
 * contrôle), est refusée sur les routes authentifiées (426) et à la connexion socket. Absent ou illisible : aucun refus.
 * Distinct de `APP_MIN_VERSION`, qui n'affiche qu'un bandeau refermable.
 *
 * Ce n'est pas une barrière de sécurité : un client modifié peut annoncer la version qu'il veut. Il évite qu'une app
 * dépassée écrive ou lise des formats qu'elle ne connaît pas.
 */
export const APP_VERSION_HEADER = 'x-synco-app-version';
export const APP_TOO_OLD = 'APP_TOO_OLD';
export const NO_APP_VERSION = '0.0.0';

const SEMVER = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Version « x.y.z » normalisée (sans « v », sans suffixe), ou `null` si la valeur est illisible. */
export function normalizeAppVersion(raw: unknown): string | null {
    const m = typeof raw === 'string' ? SEMVER.exec(raw.trim()) : null;
    return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}` : null;
}

export const requiredAppVersion = (): string => normalizeAppVersion(process.env.APP_REQUIRED_VERSION) ?? NO_APP_VERSION;

/** `sent` est-elle refusée ? Une version absente ou illisible l'est dès qu'une version est exigée. */
export function isAppTooOld(sent: unknown, required = requiredAppVersion()): boolean {
    if (required === NO_APP_VERSION) return false;
    const version = normalizeAppVersion(sent);
    if (!version) return true;
    const have = version.split('.').map(Number);
    const want = required.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (have[i] !== want[i]) return have[i]! < want[i]!;
    return false;
}

export const appTooOldBody = () => ({
    error: 'Cette version de Synco est trop ancienne : mettez l\'application à jour.',
    code: APP_TOO_OLD,
    requiredVersion: requiredAppVersion(),
});
