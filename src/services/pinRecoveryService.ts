import { timingSafeEqual } from 'node:crypto';
import { p256_oprf } from '@noble/curves/nist.js';
import { prisma } from '@/lib/prisma.js';

/**
 * Récupération par PIN (E2EE v4, synco_app doc/securite/13-e2ee-v4-multi-appareil.md §6, §14) :
 * synco_api est l'un des deux acteurs OPRF (RFC 9497, P-256). L'autre est synco_keyguard, service
 * isolé. Le client envoie son PIN aveuglé à chacun ; la clé qui ouvre l'enveloppe d'AK combine les
 * deux sorties. Ni l'un ni l'autre ne voit le PIN ni ne peut le tester seul : il faut voler les clés
 * OPRF des DEUX acteurs pour forcer les 10 000 PIN hors ligne.
 *
 * Chaque évaluation compte comme un essai (10 au plus). Le compteur revient à zéro sur preuve de
 * réussite (jeton dérivé de la clé complète) ou par une nouvelle activation, qui tire une clé neuve
 * gardée en attente : une activation ne peut pas servir d'oracle sur la clé active.
 *
 * Le jeton de réussite reçu ici est propre à synco_api (version 2) et ne vaut rien chez le keyguard. Les
 * comptes plus anciens ont un jeton commun aux deux (version 1), remplacé à la prochaine saisie correcte.
 */

export const PIN_RECOVERY_MAX_ATTEMPTS = 10;
export const PIN_RECOVERY_PENDING_TTL_MS = 10 * 60 * 1000;

const oprf = p256_oprf.oprf;
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

export class PinRecoveryError extends Error {
  constructor(readonly status: number, message: string, readonly body: Record<string, unknown> = {}) {
    super(message);
  }
}

function evaluate(keyB64: string, blindedB64: string): string {
  const key = unb64(keyB64);
  try {
    return b64(oprf.blindEvaluate(key, unb64(blindedB64)));
  } catch {
    throw new PinRecoveryError(400, 'Élément aveuglé invalide.');
  } finally {
    key.fill(0);
  }
}

export async function pinRecoveryStatus(userId: string) {
  const row = await prisma.pinRecovery.findUnique({ where: { userId }, select: { oprfKey: true, envelope: true, failures: true, verifyVersion: true } });
  const enabled = !!row?.oprfKey && !!row.envelope;
  return {
    enabled,
    attemptsLeft: enabled ? Math.max(0, PIN_RECOVERY_MAX_ATTEMPTS - row!.failures) : 0,
    locked: enabled && row!.failures >= PIN_RECOVERY_MAX_ATTEMPTS,
    separateProof: enabled && row!.verifyVersion >= 2,
  };
}

/** Activation, étape 1 : clé neuve en attente (la clé active n'est pas touchée). */
export async function beginPinRecovery(userId: string, blinded: string) {
  const { secretKey } = oprf.generateKeyPair();
  const pendingKey = b64(secretKey);
  secretKey.fill(0);
  const evaluated = evaluate(pendingKey, blinded);
  const pendingId = crypto.randomUUID();
  const pendingAt = new Date();
  await prisma.pinRecovery.upsert({
    where: { userId },
    create: { userId, pendingId, pendingKey, pendingAt },
    update: { pendingId, pendingKey, pendingAt },
  });
  return { setupId: pendingId, evaluated };
}

/** Activation, étape 2 : la clé en attente devient active avec son enveloppe ; compteur à zéro. */
export async function commitPinRecovery(userId: string, setupId: string, verifyHash: string, envelope: string, verifyVersion: 1 | 2 = 1) {
  const ok = await prisma.$transaction(async (tx) => {
    const row = await tx.pinRecovery.findUnique({ where: { userId } });
    if (!row?.pendingKey || row.pendingId !== setupId || !row.pendingAt
      || row.pendingAt.getTime() < Date.now() - PIN_RECOVERY_PENDING_TTL_MS) return false;
    await tx.pinRecovery.update({
      where: { userId },
      data: { oprfKey: row.pendingKey, verifyHash, verifyVersion, envelope, failures: 0, pendingId: null, pendingKey: null, pendingAt: null },
    });
    return true;
  });
  if (!ok) throw new PinRecoveryError(409, 'Activation introuvable ou expirée.');
}

/** Récupération : un essai compté (atomiquement), puis l'évaluation et l'enveloppe. */
export async function evaluatePinRecovery(userId: string, blinded: string) {
  const { count } = await prisma.pinRecovery.updateMany({
    where: { userId, oprfKey: { not: null }, failures: { lt: PIN_RECOVERY_MAX_ATTEMPTS } },
    data: { failures: { increment: 1 } },
  });
  const row = await prisma.pinRecovery.findUnique({ where: { userId }, select: { oprfKey: true, envelope: true, failures: true } });
  if (!row?.oprfKey || !row.envelope) throw new PinRecoveryError(404, 'Récupération par PIN non activée.');
  if (count === 0) throw new PinRecoveryError(423, "Trop d'essais : la récupération par PIN est bloquée.", { attemptsLeft: 0 });
  return {
    evaluated: evaluate(row.oprfKey, blinded),
    envelope: row.envelope,
    attemptsLeft: Math.max(0, PIN_RECOVERY_MAX_ATTEMPTS - row.failures),
  };
}

/**
 * Preuve de réussite : remet le compteur à zéro. `nextVerifyHash` remplace une empreinte de version 1 par
 * celle d'un jeton propre à synco_api ; la clé et l'enveloppe ne changent pas.
 */
export async function verifyPinRecovery(userId: string, token: string, nextVerifyHash?: string) {
  const row = await prisma.pinRecovery.findUnique({ where: { userId }, select: { verifyHash: true } });
  if (!row?.verifyHash) throw new PinRecoveryError(404, 'Récupération par PIN non activée.');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', unb64(token)));
  const expected = unb64(row.verifyHash);
  if (expected.length !== digest.length || !timingSafeEqual(expected, digest)) throw new PinRecoveryError(422, 'Preuve invalide.');
  if (nextVerifyHash === undefined) {
    await prisma.pinRecovery.update({ where: { userId }, data: { failures: 0 } });
    return;
  }
  const { count } = await prisma.pinRecovery.updateMany({
    where: { userId, verifyHash: row.verifyHash, verifyVersion: 1 },
    data: { verifyHash: nextVerifyHash, verifyVersion: 2, failures: 0 },
  });
  if (count === 0) throw new PinRecoveryError(409, 'Empreinte déjà remplacée.');
}
