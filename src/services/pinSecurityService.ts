import { prisma } from '@/lib/prisma.js';
import { sendEmail } from './emailService.js';

// 5 premiers échecs gratuits (faute de frappe) avant tout verrou.
export const FREE_ATTEMPTS = 5;
// Email de sécurité dès le 3e échec consécutif, avant même l'épuisement des
// tentatives gratuites, pour laisser une chance de réagir avant le verrou.
export const ALERT_THRESHOLD = 3;

const BACKOFF_STEPS_SEC = [30, 120, 600, 3600, 86400]; // 30s, 2min, 10min, 1h, 24h
const BACKOFF_CAP_SEC = 86400;

// Backoff exponentiel plafonné : tentatives 1-5 gratuites, 6 -> 30s, 7 -> 2min,
// 8 -> 10min, 9 -> 1h, 10+ -> 24h (plafond, ne réescalade plus au-delà).
export function computeLockout(failedAttempts: number): Date | null {
  if (failedAttempts <= FREE_ATTEMPTS) return null;
  const stepIndex = Math.min(failedAttempts - FREE_ATTEMPTS - 1, BACKOFF_STEPS_SEC.length - 1);
  const seconds = BACKOFF_STEPS_SEC[stepIndex] ?? BACKOFF_CAP_SEC;
  return new Date(Date.now() + seconds * 1000);
}

// Appelé depuis initE2EE/resetE2EE après l'écriture des champs E2EE de User.
// pinSalt v3 ("v3:" prefix) => upsert verifier/wrapSecret et remise à zéro du
// lockout (un reset ne doit pas hériter d'anciens échecs). pinSalt legacy/v2
// => supprime toute ligne UserPinSecret orpheline d'un précédent passage en
// v3, pour ne jamais laisser un état mort que /pin/unlock pourrait encore
// consulter par erreur.
export async function syncPinSecret(
  userId: string,
  pinSalt: string,
  verifier: string | undefined,
  wrapSecret: string | undefined
): Promise<void> {
  const isV3 = pinSalt.startsWith('v3:');

  if (isV3 && verifier && wrapSecret) {
    await prisma.userPinSecret.upsert({
      where: { userId },
      create: { userId, verifier, wrapSecret },
      update: { verifier, wrapSecret, failedAttempts: 0, lockedUntil: null, lastFailedAt: null, alertedAt: null },
    });
  } else {
    await prisma.userPinSecret.deleteMany({ where: { userId } }).catch(() => {});
  }
}

// Alerte l'utilisateur (in-app + email) de tentatives de PIN suspectes.
// Appelée au plus une fois par épisode de lockout (gardée par alertedAt côté
// appelant) pour ne pas spammer un utilisateur attaqué à chaque tentative.
export async function sendPinLockoutAlert(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user?.email) return;

  await prisma.notification.create({
    data: {
      userId,
      senderId: userId, // auto-notification système ; senderId est nullable sur Notification
      type: 'CUSTOM',
      title: 'Tentatives de code PIN suspectes',
      body: 'Plusieurs tentatives incorrectes de déverrouillage de votre code PIN ont été détectées sur votre compte.',
    },
  }).catch(() => {});

  await sendEmail({
    to: user.email,
    subject: 'Synco : tentatives suspectes sur votre code PIN',
    html: `<p>Plusieurs tentatives incorrectes de déverrouillage de votre code PIN ont été détectées sur votre compte.</p><p>Si ce n'était pas vous, réinitialisez votre code PIN dès que possible depuis l'application.</p>`,
    text: "Plusieurs tentatives incorrectes de déverrouillage de votre code PIN ont été détectées. Si ce n'était pas vous, réinitialisez votre code PIN dès que possible.",
  }).catch(() => {});
}
