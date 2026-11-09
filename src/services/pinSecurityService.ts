import { prisma } from '@/lib/prisma.js';
import { createHash, randomInt } from 'node:crypto';
import { sendEmail } from './emailService.js';
import { buildEmail, SECURITY_FOOTER } from './emailBuilder.js';
import { appDomain } from './emailLayout.js';
import { safeEquals } from '@/utils/safeCompare.js';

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
    ...buildEmail({
      subject: 'Synco : tentatives suspectes sur votre code PIN',
      eyebrow: 'Sécurité',
      title: 'Tentatives suspectes sur votre code PIN',
      blocks: [
        { type: 'paragraph', text: 'Plusieurs tentatives incorrectes de déverrouillage de votre code PIN ont été détectées sur votre compte.' },
        { type: 'callout', tone: 'warning', title: "Ce n'était pas vous ?", text: "Réinitialisez votre code PIN dès que possible depuis l'application." },
      ],
      cta: { label: 'Ouvrir Synco', url: appDomain() },
      footer: SECURITY_FOOTER,
    }),
  }).catch(() => {});
}

// --- Réinitialisation du PIN : validation par email ---------------------
export const RESET_CODE_TTL_MS = 15 * 60 * 1000;
export const RESET_VERIFIED_TTL_MS = 10 * 60 * 1000; // fenêtre pour définir le nouveau PIN après validation
export const RESET_RESEND_COOLDOWN_MS = 60 * 1000;
export const RESET_MAX_ATTEMPTS = 5;

const hashResetCode = (userId: string, code: string) =>
  createHash('sha256').update(`${userId}:${code}`).digest('hex');

export type ResetRequestResult = { ok: true } | { ok: false; retryAfterSeconds: number };

// Génère un code à 6 chiffres, le stocke haché et l'envoie par email. Refuse
// si une demande a été émise il y a moins de RESET_RESEND_COOLDOWN_MS.
export async function requestPinReset(userId: string): Promise<ResetRequestResult | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user?.email) return null;

  const existing = await prisma.pinResetRequest.findUnique({ where: { userId } });
  if (existing) {
    const wait = existing.createdAt.getTime() + RESET_RESEND_COOLDOWN_MS - Date.now();
    if (wait > 0) return { ok: false, retryAfterSeconds: Math.ceil(wait / 1000) };
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const data = {
    codeHash: hashResetCode(userId, code),
    expiresAt: new Date(Date.now() + RESET_CODE_TTL_MS),
    attempts: 0,
    verifiedAt: null,
    createdAt: new Date(),
  };
  await prisma.pinResetRequest.upsert({ where: { userId }, create: { userId, ...data }, update: data });

  await sendEmail({
    to: user.email,
    ...buildEmail({
      subject: 'Synco : confirmez la réinitialisation de votre code PIN',
      eyebrow: 'Sécurité',
      title: 'Réinitialisation de votre code PIN',
      preview: `Code de confirmation : ${code}`,
      blocks: [
        { type: 'paragraph', text: 'Une réinitialisation de votre code PIN a été demandée. Saisissez ce code dans Synco pour la confirmer :' },
        { type: 'code', value: code, caption: 'Ce code expire dans 15 minutes.' },
        { type: 'callout', tone: 'danger', title: 'Attention', text: 'Si vous confirmez, tous vos messages déjà envoyés et reçus deviendront définitivement illisibles.' },
        { type: 'paragraph', muted: true, text: "Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail et changez votre mot de passe." },
      ],
      footer: SECURITY_FOOTER,
    }),
  });
  return { ok: true };
}

export type ResetConfirmResult = 'ok' | 'invalid' | 'expired' | 'too_many' | 'none';

export async function confirmPinReset(userId: string, code: string): Promise<ResetConfirmResult> {
  const req = await prisma.pinResetRequest.findUnique({ where: { userId } });
  if (!req) return 'none';
  if (req.expiresAt.getTime() < Date.now()) {
    await prisma.pinResetRequest.delete({ where: { userId } }).catch(() => {});
    return 'expired';
  }
  if (req.attempts >= RESET_MAX_ATTEMPTS) return 'too_many';

  if (!safeEquals(req.codeHash, hashResetCode(userId, code))) {
    await prisma.pinResetRequest.update({ where: { userId }, data: { attempts: { increment: 1 } } });
    return req.attempts + 1 >= RESET_MAX_ATTEMPTS ? 'too_many' : 'invalid';
  }
  await prisma.pinResetRequest.update({ where: { userId }, data: { verifiedAt: new Date() } });
  return 'ok';
}

// Consomme la validation : true une seule fois, dans la fenêtre autorisée.
export async function consumeVerifiedPinReset(userId: string): Promise<boolean> {
  const req = await prisma.pinResetRequest.findUnique({ where: { userId } });
  if (!req?.verifiedAt || req.verifiedAt.getTime() + RESET_VERIFIED_TTL_MS < Date.now()) return false;
  const { count } = await prisma.pinResetRequest.deleteMany({ where: { userId, verifiedAt: req.verifiedAt } });
  return count === 1;
}

export async function sendPinResetDoneNotice(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user?.email) return;
  await sendEmail({
    to: user.email,
    ...buildEmail({
      subject: 'Synco : votre code PIN a été réinitialisé',
      eyebrow: 'Sécurité',
      title: 'Code PIN réinitialisé',
      blocks: [
        { type: 'paragraph', text: "Votre code PIN vient d'être réinitialisé. Vos anciens messages sont désormais illisibles." },
        { type: 'callout', tone: 'danger', title: "Ce n'était pas vous ?", text: 'Changez immédiatement votre mot de passe.' },
      ],
      cta: { label: 'Ouvrir Synco', url: appDomain() },
      footer: SECURITY_FOOTER,
    }),
  }).catch(() => {});
}
