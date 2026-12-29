import { v5Enabled } from './identitySig.js';

/**
 * Calendrier de la migration vers l'E2EE v5 (D11, D46) : une seule date d'ouverture pour tout le serveur, posée
 * dans `E2EE_V5_MIGRATION_OPENS_AT` (ISO 8601, ex. `2027-03-01T08:00:00Z`), et une échéance 30 jours plus tard.
 *
 * - Avant l'ouverture (ou réglage absent, invalide, ou `E2EE_V5` coupé) : rien ne change pour les comptes v4.
 * - Ouverte : l'écran de migration est proposé ; un salon ou un espace dont tous les détenteurs sont en v5
 *   change de clé.
 * - Échéance passée : un compte qui n'est pas en v5 ne reçoit plus de clé de salon ni d'espace.
 */
export const MIGRATION_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

export interface MigrationSchedule { open: boolean; opensAt: string | null; deadline: string | null; deadlinePassed: boolean }

let warned = '';

function opening(): number | null {
  const raw = process.env.E2EE_V5_MIGRATION_OPENS_AT?.trim();
  if (!raw) return null;
  const t = /^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : NaN;
  if (Number.isNaN(t)) {
    // Un réglage illisible ferme la migration : jamais d'échéance devinée.
    if (warned !== raw) { warned = raw; console.error('[E2EE v5] E2EE_V5_MIGRATION_OPENS_AT illisible (ISO 8601 attendu) : migration fermée.'); }
    return null;
  }
  return t;
}

export function migrationSchedule(now = Date.now()): MigrationSchedule {
  const at = v5Enabled() ? opening() : null;
  if (at === null) return { open: false, opensAt: null, deadline: null, deadlinePassed: false };
  const deadline = at + MIGRATION_GRACE_MS;
  return { open: now >= at, opensAt: new Date(at).toISOString(), deadline: new Date(deadline).toISOString(), deadlinePassed: now >= deadline };
}

export const migrationOpen = (now = Date.now()): boolean => migrationSchedule(now).open;
export const migrationDeadlinePassed = (now = Date.now()): boolean => migrationSchedule(now).deadlinePassed;
