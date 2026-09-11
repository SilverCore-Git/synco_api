import crypto from 'node:crypto';
import { prisma } from '@/lib/prisma.js';

// ============================================
// Configuration du chiffrement
// ============================================

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16; // 128 bits for GCM
const KEY_LENGTH = 32; // 256 bits

// Clé maître Synco pour chiffrer les clés privées
// DOIT être configurée dans .env
const SYNCO_MASTER_KEY = process.env.SYNCO_WEBHOOK_MASTER_KEY || '';

// This module is also run directly to generate a fresh master key (see
// generateMasterKey()/main() below) — in that one case there's no key yet
// by design, so the fail-fast check below must not block it.
const isDirectRun = import.meta.url === `file://${process.argv[1]}`;

if (!isDirectRun && (!SYNCO_MASTER_KEY || SYNCO_MASTER_KEY.length < 44)) {
  throw new Error(
    'SYNCO_WEBHOOK_MASTER_KEY must be set (min 44 base64 chars / 32 bytes) — ' +
    'generate with: bun run src/utils/webhookCrypto.ts — see .env.example'
  );
}

// ============================================
// Génération des clés
// ============================================

/**
 * @deprecated Générait une clé symétrique présentée comme une paire
 * asymétrique — publicKey === privateKey (cf. audit H4). Conservée
 * uniquement pour déchiffrer les webhooks créés avant la migration ECDH ;
 * ne plus utiliser pour de nouveaux webhooks — voir generateECDHKeyPair().
 */
export async function generateLegacySymmetricKey(): Promise<{ publicKey: string; privateKey: string }> {
  const secretKey = crypto.randomBytes(KEY_LENGTH);
  const value = secretKey.toString('base64');
  return { publicKey: value, privateKey: value };
}

/**
 * Génère une clé ECDH P-256 (plus sécurisé pour l'échange de clés)
 * Retourne la clé publique en PEM et la clé privée en DER (base64)
 */
export async function generateECDHKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1', // P-256
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem'
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem'
    }
  });
  
  return {
    publicKey: publicKey.toString(),
    privateKey: privateKey.toString()
  };
}

/**
 * Dérive une clé AES-256 à partir d'une clé partagée ECDH
 * Utilise HKDF-SHA256 pour la dérivation de clé
 */
export function deriveAESKey(sharedSecret: Buffer, salt: Buffer = crypto.randomBytes(16)): {
  key: Buffer;
  iv: Buffer;
  salt: Buffer;
} {
  // HKDF-SHA256 pour dériver une clé de 256 bits
  const hkdf = crypto.createHmac('sha256', salt);
  hkdf.update(sharedSecret);
  const keyMaterial = hkdf.digest();

  // On utilise les premiers 32 octets pour la clé AES
  const key = keyMaterial.slice(0, KEY_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);

  return { key, iv, salt };
}

/**
 * Calcule le secret partagé ECDH entre notre clé privée (PEM PKCS8) et la
 * clé publique éphémère de l'expéditeur (PEM SPKI), puis dérive la clé AES
 * correspondante via HKDF-SHA256 avec le sel fourni par l'expéditeur.
 *
 * Contrairement à `deriveAESKey`, le sel doit être transmis par l'appelant
 * (chiffrement) et rejoué tel quel (déchiffrement) — sans quoi les deux
 * parties dérivent des clés différentes.
 */
export function deriveWebhookAESKeyFromECDH(
  ourPrivateKeyPem: string,
  theirPublicKeyPem: string,
  saltBase64: string
): Buffer {
  const ourPrivateKey = crypto.createPrivateKey(ourPrivateKeyPem);
  const theirPublicKey = crypto.createPublicKey(theirPublicKeyPem);
  const sharedSecret = crypto.diffieHellman({ privateKey: ourPrivateKey, publicKey: theirPublicKey });
  const salt = Buffer.from(saltBase64, 'base64');
  const hkdf = crypto.createHmac('sha256', salt);
  hkdf.update(sharedSecret);
  return hkdf.digest().subarray(0, KEY_LENGTH);
}

// ============================================
// Chiffrement des clés privées (stockage)
// ============================================

/**
 * Chiffre une clé privée avec la clé maître Synco
 * Utilise AES-256-GCM
 */
export async function encryptPrivateKey(privateKey: string): Promise<{ encrypted: string; iv: string }> {
  if (!SYNCO_MASTER_KEY) {
    throw new Error('SYNCO_MASTER_KEY non configuré');
  }
  
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(
    ALGORITHM,
    Buffer.from(SYNCO_MASTER_KEY, 'base64'),
    iv
  );
  
  let encrypted = cipher.update(privateKey, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  
  return {
    encrypted,
    iv: iv.toString('base64')
  };
}

/**
 * Déchiffre une clé privée avec la clé maître Synco
 */
export async function decryptPrivateKey(encrypted: string, iv: string): Promise<string> {
  if (!SYNCO_MASTER_KEY) {
    throw new Error('SYNCO_MASTER_KEY non configuré');
  }
  
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    Buffer.from(SYNCO_MASTER_KEY, 'base64'),
    Buffer.from(iv, 'base64')
  );
  
  let decrypted = decipher.update(encrypted, 'base64', 'utf8');
  decrypted += decipher.final('utf8');
  
  return decrypted;
}

// ============================================
// Chiffrement des messages (E2EE)
// ============================================

/**
 * Chiffre un message avec une clé AES-256-GCM
 */
export async function encryptMessage(
  message: string,
  key: string
): Promise<{ ciphertext: string; iv: string; tag: string }> {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(
    ALGORITHM,
    Buffer.from(key, 'base64'),
    iv
  );
  
  let ciphertext = cipher.update(message, 'utf8', 'base64');
  ciphertext += cipher.final('base64');
  
  const tag = cipher.getAuthTag().toString('base64');
  
  return {
    ciphertext,
    iv: iv.toString('base64'),
    tag
  };
}

/**
 * Déchiffre un message avec une clé AES-256-GCM
 */
export async function decryptMessage(
  ciphertext: string,
  iv: string,
  tag: string,
  key: string
): Promise<string> {
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    Buffer.from(key, 'base64'),
    Buffer.from(iv, 'base64')
  );
  
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  
  let decrypted = decipher.update(ciphertext, 'base64', 'utf8');
  decrypted += decipher.final('utf8');
  
  return decrypted;
}

/**
 * @deprecated Non utilisé (aucun appelant dans le code) et bâti sur
 * l'hypothèse symétrique historique (cf. H4) — `decryptPrivateKey` renvoie
 * désormais une clé privée ECDH en PEM pour les webhooks créés après la
 * migration, pas une clé AES brute. Le flux de déchiffrement réel est dans
 * `receiveWebhook` (src/controllers/webhooks.ts), via
 * `deriveWebhookAESKeyFromECDH`.
 */
export async function encryptWithWebhookKey(
  message: string,
  webhookId: string
): Promise<{ ciphertext: string; iv: string; tag: string } | null> {
  const webhook = await prisma.webhook.findUnique({
    where: { id: webhookId }
  });
  
  if (!webhook || !webhook.privateKey || !webhook.keyIv || !webhook.e2eeEnabled) {
    return null;
  }
  
  try {
    const privateKey = await decryptPrivateKey(webhook.privateKey, webhook.keyIv);
    return encryptMessage(message, privateKey);
  } catch {
    return null;
  }
}

/**
 * Déchiffre un message avec la clé privée d'un webhook
 */
export async function decryptWithWebhookKey(
  ciphertext: string,
  iv: string,
  tag: string,
  webhookId: string
): Promise<string | null> {
  const webhook = await prisma.webhook.findUnique({
    where: { id: webhookId }
  });
  
  if (!webhook || !webhook.privateKey || !webhook.keyIv || !webhook.e2eeEnabled) {
    return null;
  }
  
  try {
    const privateKey = await decryptPrivateKey(webhook.privateKey, webhook.keyIv);
    return decryptMessage(ciphertext, iv, tag, privateKey);
  } catch {
    return null;
  }
}

// ============================================
// Utilitaires de validation
// ============================================

/**
 * Valide qu'une clé est au bon format (base64, 32 bytes)
 */
export function isValidKey(key: string): boolean {
  try {
    const buffer = Buffer.from(key, 'base64');
    return buffer.length === KEY_LENGTH;
  } catch {
    return false;
  }
}

/**
 * Valide qu'un IV est au bon format (base64, 16 bytes)
 */
export function isValidIV(iv: string): boolean {
  try {
    const buffer = Buffer.from(iv, 'base64');
    return buffer.length === IV_LENGTH;
  } catch {
    return false;
  }
}

/**
 * Génère une clé maître sécurisée (à mettre dans .env)
 * Utiliser: bun run --hot src/utils/webhookCrypto.ts
 */
export function generateMasterKey(): string {
  return crypto.randomBytes(KEY_LENGTH).toString('base64');
}

// Exporter la fonction de génération si on veut la lancer directement
export async function main() {
  console.log('Clé maître générée (à mettre dans SYNCO_MASTER_KEY):');
  console.log(generateMasterKey());
}

// Auto-execute si le fichier est lancé directement
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(console.error);
}
