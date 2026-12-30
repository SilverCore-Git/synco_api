import { prisma } from '@/lib/prisma.js';
import { safeEquals } from '@/utils/safeCompare.js';
import { canonicalDeviceKey, canonicalEncryptionKey, canonicalIdentitySignKey, v5Enabled, verifyIdentitySignature } from '@/utils/identitySig.js';
import { SIGNATURE_B64_MAX } from '@/validators/index.js';
import { sendEmail } from './emailService.js';
import { buildDeviceEventEmail } from './securityEmails.js';
import { computeLockout, sendPinLockoutAlert, FREE_ATTEMPTS, ALERT_THRESHOLD } from './pinSecurityService.js';

export const MAX_DEVICES = 20;
export const MAX_OPEN_LINK_REQUESTS = 5;
export const LINK_REQUEST_TTL_MS = 5 * 60 * 1000;

export const isV4Account = (pinSalt: string | null | undefined): boolean => !!pinSalt && pinSalt.startsWith('v4:');

/** Ce qu'une transition d'identité montre à tous : clés publiques et signatures. */
export const publicTransitionSelect = {
  seq: true, oldPublicSignKey: true, newPublicKey: true, newPublicSignKey: true,
  signature: true, predecessors: true, predecessorsSignature: true, createdAt: true,
} as const;

/** JWK en JSON → chaîne canonique (clés triées) pour comparer deux sérialisations d'une même clé. */
export function canonicalJwkString(raw: string): string | null {
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    return JSON.stringify(Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b))));
  } catch {
    return null;
  }
}

/**
 * Vérifie le certificat d'un appareil contre la clé de signature d'identité du compte. Mêmes octets
 * signés que le client (synco_app, e2eeV4.ts) : le serveur ne peut pas fabriquer de certificat, mais
 * il peut refuser d'enregistrer un appareil que l'identité n'a pas certifié.
 *
 * E2EE v5 (D15, D29) : une identité ML-DSA-87 certifie une clé d'appareil ML-KEM-1024 ; une identité
 * ECDSA, une clé d'appareil EC P-256. Les deux générations ne se mélangent pas.
 */
export async function verifyDeviceCertificate(
  identitySignPublicKey: string,
  certificate: string,
  userId: string,
  device: { id: string; platform: string; publicKey: string },
): Promise<boolean> {
  const dev = canonicalDeviceKey(device.publicKey);
  const identity = canonicalIdentitySignKey(identitySignPublicKey);
  if (!dev || !identity || dev.generation !== identity.generation) return false;
  const message = new TextEncoder().encode(`synco-e4-device-cert|${userId}|${device.id}|${device.platform}|${dev.canonical}`);
  return verifyIdentitySignature(identity.canonical, certificate, message, 'deviceCert');
}

/**
 * Certificat d'une clé d'appareil ML-KEM-1024 PRÉPARÉE par un appareil v4 (D45) : signé par l'identité v4
 * (ECDSA) actuelle du compte, sous une étiquette distincte du certificat d'appareil, pour qu'aucun des deux ne
 * passe pour l'autre. Mêmes octets que synco_app (e2eeV4.ts, preparedDeviceKeyBytes).
 */
export async function verifyPreparedDeviceKey(
  identitySignPublicKey: string,
  certificate: string,
  userId: string,
  device: { id: string; publicKey: string },
): Promise<boolean> {
  const dev = canonicalDeviceKey(device.publicKey);
  const identity = canonicalIdentitySignKey(identitySignPublicKey);
  if (dev?.generation !== 'v5' || identity?.generation !== 'v4') return false;
  const message = new TextEncoder().encode(`synco-e4-prepared-device-key|${userId}|${device.id}|${dev.canonical}`);
  return verifyIdentitySignature(identity.canonical, certificate, message, 'deviceCert');
}

export type PinProofResult =
  | { ok: true }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Preuve du PIN v3 pour migrer vers la v4 : même vérificateur, même verrou exponentiel et mêmes
 * alertes que /me/pin/unlock. Sans elle, une session Keycloak volée suffirait à réenvelopper
 * (et donc à rendre illisibles) les clés d'identité d'un compte.
 */
export async function verifyPinProof(userId: string, submittedVerifier: string): Promise<PinProofResult> {
  const record = await prisma.userPinSecret.findUnique({ where: { userId } });
  if (!record) return { ok: false, status: 404, body: { error: 'No v3 PIN configured for this account' } };

  if (record.lockedUntil && record.lockedUntil > new Date()) {
    return { ok: false, status: 429, body: { error: 'Locked', retryAfterSeconds: Math.ceil((record.lockedUntil.getTime() - Date.now()) / 1000) } };
  }

  if (!safeEquals(record.verifier, submittedVerifier)) {
    const failedAttempts = record.failedAttempts + 1;
    const lockedUntil = computeLockout(failedAttempts);
    await prisma.userPinSecret.update({ where: { userId }, data: { failedAttempts, lockedUntil, lastFailedAt: new Date() } });
    if (failedAttempts >= ALERT_THRESHOLD && !record.alertedAt) {
      await prisma.userPinSecret.update({ where: { userId }, data: { alertedAt: new Date() } }).catch(() => {});
      sendPinLockoutAlert(userId).catch(() => {});
    }
    if (lockedUntil) {
      return { ok: false, status: 429, body: { error: 'Locked', retryAfterSeconds: Math.ceil((lockedUntil.getTime() - Date.now()) / 1000) } };
    }
    return { ok: false, status: 422, body: { error: 'Invalid PIN', attemptsRemaining: Math.max(0, FREE_ATTEMPTS - failedAttempts) } };
  }

  await prisma.userPinSecret.update({ where: { userId }, data: { failedAttempts: 0, lockedUntil: null, lastFailedAt: null, alertedAt: null } });
  return { ok: true };
}

export type DeviceEvent = 'added' | 'removed' | 'link-requested' | 'recovery-changed'
  | 'pin-recovery-enabled' | 'pin-recovery-disabled' | 'pin-recovery-attempt' | 'identity-rotated';

const MESSAGES: Record<DeviceEvent, (name?: string) => { title: string; body: string }> = {
  added: (n) => ({ title: 'Nouvel appareil ajouté', body: `L'appareil « ${n} » a été ajouté à votre compte.` }),
  removed: (n) => ({ title: 'Appareil déconnecté', body: `L'appareil « ${n} » a été retiré de votre compte.` }),
  'link-requested': (n) => ({ title: 'Demande de connexion d\'un appareil', body: `L'appareil « ${n} » demande à se connecter à votre compte. Ne la validez que si c'est bien vous.` }),
  'recovery-changed': () => ({ title: 'Clé de récupération modifiée', body: 'La clé de récupération de votre compte a été modifiée.' }),
  'pin-recovery-enabled': () => ({ title: 'Récupération par code PIN activée', body: 'La récupération de vos messages par code PIN a été activée sur votre compte.' }),
  'pin-recovery-disabled': () => ({ title: 'Récupération par code PIN désactivée', body: 'La récupération de vos messages par code PIN a été désactivée sur votre compte.' }),
  'identity-rotated': () => ({ title: 'Clés de chiffrement renouvelées', body: 'Les clés de chiffrement de votre compte ont été renouvelées. Vos contacts recevront automatiquement les nouvelles.' }),
  'pin-recovery-attempt': (n) => ({ title: 'Tentative de récupération par code PIN', body: `Un appareil tente de récupérer vos messages avec votre code PIN (essais restants : ${n}). Si ce n'est pas vous, désactivez la récupération par PIN depuis un appareil connecté.` }),
};

/**
 * Alerte l'utilisateur (notification in-app + e-mail) d'un changement de ses appareils. Un intrus
 * qui lie un appareil ou modifie la récupération déclenche ainsi un signal chez le propriétaire.
 */
export async function notifyDeviceEvent(userId: string, event: DeviceEvent, deviceName?: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) return;
  const { title, body } = MESSAGES[event](deviceName);

  await prisma.notification.create({
    data: { userId, senderId: userId, type: 'CUSTOM', title, body },
  }).catch(() => {});

  if (!user.email) return;
  await sendEmail({
    to: user.email,
    ...buildDeviceEventEmail(title, body),
  }).catch(() => {});
}

// --- Rotation d'identité ------------------------------------------------------

/** Réponse commune aux routes qui créeraient une identité RSA neuve alors que la v5 est ouverte (D36). */
export const V5_REQUIRED = {
  status: 409,
  body: { error: "Ce serveur crée désormais des identités E2EE v5 : mettez l'application à jour.", reason: 'v5_required' },
} as const;

/**
 * Contrôle d'une identité fournie par le client (création, réinitialisation) : une paire v5 doit
 * être complète (ML-KEM-1024 + ML-DSA-87) et n'est acceptée qu'une fois la P2 activée (E2EE_V5).
 * Une paire v4 passe comme avant, sauf si elle est neuve (`fresh`) alors que la v5 est ouverte (D36).
 * Rend null si tout va bien, sinon la réponse d'erreur.
 */
export function checkIdentityGeneration(
  publicKey: string, publicSignKey: string, opts: { fresh?: boolean } = {},
): { status: number; body: { error: string; reason: string } } | null {
  const enc = canonicalEncryptionKey(publicKey);
  const sig = canonicalIdentitySignKey(publicSignKey);
  const anyV5 = enc?.generation === 'v5' || sig?.generation === 'v5';
  if (!anyV5) {
    // D36 : une fois la v5 ouverte, plus aucune identité RSA neuve (création, réinitialisation).
    // La migration v3 → v4 (mêmes clés) n'est pas une identité neuve.
    if (opts.fresh && v5Enabled()) return V5_REQUIRED;
    return null;
  }
  if (enc?.generation !== 'v5' || sig?.generation !== 'v5') {
    return { status: 400, body: { error: "Identité incohérente : ML-KEM-1024 et ML-DSA-87 vont ensemble.", reason: 'identity_mixed' } };
  }
  if (!v5Enabled()) return { status: 409, body: { error: "Les identités v5 ne sont pas encore ouvertes sur ce serveur.", reason: 'v5_disabled' } };
  return null;
}

/** JWK RSA canonique (RFC 7638 : e, kty, n) — même forme que synco_app (keyTrust, session.ts). */
export function canonicalRsa(raw: string): string | null {
  try {
    const k = JSON.parse(raw);
    if (k?.kty !== 'RSA' || typeof k.n !== 'string' || typeof k.e !== 'string') return null;
    return JSON.stringify({ e: k.e, kty: 'RSA', n: k.n });
  } catch {
    return null;
  }
}

/** JWK EC P-256 canonique (crv, kty, x, y). */
export function canonicalEc(raw: string): string | null {
  try {
    const k = JSON.parse(raw);
    if (k?.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string') return null;
    return JSON.stringify({ crv: 'P-256', kty: 'EC', x: k.x, y: k.y });
  } catch {
    return null;
  }
}

/** Mêmes octets que synco_app (e2eeV4.ts, identityTransitionBytes). */
export const identityTransitionMessage = (userId: string, seq: number, oldSign: string, newPub: string, newSign: string) =>
  new TextEncoder().encode(`synco-e4-identity-transition|${userId}|${seq}|${oldSign}|${newPub}|${newSign}`);

/**
 * Signature de la transition par l'ANCIENNE clé de signature (celle que stocke encore le serveur) :
 * ECDSA pour une identité v4, ML-DSA-87 pour une identité v5 (D29). La nouvelle paire est d'une seule
 * génération (RSA + ECDSA, ou ML-KEM + ML-DSA), et une identité v5 ne redescend jamais en v4.
 */
export async function verifyIdentityTransition(
  oldPublicSignKey: string, userId: string, seq: number, newPublicKey: string, newPublicSignKey: string, signature: string,
): Promise<boolean> {
  const oldSign = canonicalIdentitySignKey(oldPublicSignKey);
  const newPub = canonicalEncryptionKey(newPublicKey);
  const newSign = canonicalIdentitySignKey(newPublicSignKey);
  if (!oldSign || !newPub || !newSign || newPub.generation !== newSign.generation) return false;
  if (oldSign.generation === 'v5' && newSign.generation !== 'v5') return false;
  return verifyIdentitySignature(
    oldSign.canonical, signature, identityTransitionMessage(userId, seq, oldSign.canonical, newPub.canonical, newSign.canonical), 'identityTransition',
  );
}

// --- Anciennes clés reconnues par la clé actuelle (contre-signature) ---------

export interface PredecessorList { keys: string[]; signature: string }

/** Empreinte d'une clé de signature : SHA-256 (hex minuscule) de son JWK canonique. */
export const signKeyFingerprint = async (canonicalSignKey: string) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalSignKey))).toString('hex');

/** Mêmes octets que synco_app (e2eeV4.ts, identityPredecessorsBytes). */
export const identityPredecessorsMessage = (userId: string, signKey: string, keys: string[]) =>
  new TextEncoder().encode(`synco-e4-identity-predecessors|${userId}|${signKey}|${keys.join(',')}`);

/**
 * Liste acceptable : signée par `publicSignKey`, et faite d'anciennes clés du compte (`oldSignKeys`, dans l'ordre de la
 * chaîne), sans doublon ni changement d'ordre. ECDSA pour une identité v4, ML-DSA-87 pour une v5 (D29). Garde-fou contre une erreur du client : c'est le lecteur qui vérifie.
 */
export async function verifyPredecessorList(userId: string, publicSignKey: string, list: PredecessorList, oldSignKeys: string[]): Promise<boolean> {
  const signKey = canonicalIdentitySignKey(publicSignKey)?.canonical;
  if (!signKey) return false;
  const known = [...new Set(await Promise.all(oldSignKeys.map((k) => signKeyFingerprint(canonicalIdentitySignKey(k)?.canonical ?? k))))];
  const own = await signKeyFingerprint(signKey);
  const expected = known.filter((fp) => fp !== own && list.keys.includes(fp));
  if (expected.length !== list.keys.length || expected.some((fp, i) => fp !== list.keys[i])) return false;
  return verifyIdentitySignature(signKey, list.signature, identityPredecessorsMessage(userId, signKey, list.keys), 'identityPredecessors');
}

// --- Preuve de possession de l'identité (audit 2026-10-18, V4A1) -------------
//
// Une session Keycloak seule ne doit pas pouvoir écraser l'état chiffré d'un compte v4 (enveloppes,
// identité scellée, récupération, récupération par PIN, réponses de liaison) : chaque écriture
// destructrice porte une signature (ECDSA, ou ML-DSA-87 en v5) de la clé de signature d'identité, sur l'action, le corps
// exact de la requête et un ancrage (empreinte de l'identité scellée actuelle, qui change à chaque
// rotation : une preuve ne se rejoue pas après une rotation).

export type ProofAction = 'init' | 'rotate' | 'rotate-identity' | 'recovery-put' | 'recovery-delete' | 'pin-commit' | 'pin-delete' | 'link-answer' | 'keys-reseal';

/** JSON à clés triées récursivement, sans espaces : même sortie que synco_app (e2eeV4.ts, stableStringify). */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const sha256B64 = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('base64');

/** Message signé : mêmes octets que synco_app (e2eeV4.ts, actionProofMessage). */
export async function actionProofMessage(userId: string, action: ProofAction, sealedIdentity: string, body: Record<string, unknown>): Promise<string> {
  const { proof: _ignored, ...rest } = body;
  return `synco-e4-proof|${userId}|${action}|${await sha256B64(sealedIdentity)}|${await sha256B64(stableStringify(rest))}`;
}

/**
 * Verrouille la ligne du compte jusqu'à la fin de la transaction, sans SQL brut (même procédé que rowLocks.ts) : deux
 * écritures de l'état chiffré d'un même compte se suivent, et la seconde relit l'état laissé par la première.
 */
export async function lockAccountRow(db: Pick<typeof prisma, 'user'>, userId: string): Promise<boolean> {
  return (await db.user.updateMany({ where: { id: userId }, data: { updatedAt: new Date() } })).count === 1;
}

/**
 * Vérifie la preuve contre la clé de signature et l'identité scellée ACTUELLES du compte. `db` : client de la
 * transaction, pour revérifier sous le verrou (lockAccountRow) juste avant d'écrire.
 */
export async function verifyActionProof(userId: string, action: ProofAction, body: Record<string, unknown> | undefined, db: Pick<typeof prisma, 'user'> = prisma): Promise<boolean> {
  const proof = body?.proof;
  if (typeof proof !== 'string' || proof.length > SIGNATURE_B64_MAX) return false;
  const user = await db.user.findUnique({ where: { id: userId }, select: { publicSignKey: true, encryptedPrivateKey: true } });
  if (!user?.publicSignKey || !user.encryptedPrivateKey) return false;
  const message = new TextEncoder().encode(await actionProofMessage(userId, action, user.encryptedPrivateKey, body ?? {}));
  return verifyIdentitySignature(user.publicSignKey, proof, message, 'actionProof');
}
