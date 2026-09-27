import { describe, test, expect, beforeAll } from 'bun:test';
import crypto from 'node:crypto';

/**
 * Aller-retour E2EE complet d'un webhook : le service externe chiffre avec
 * la clé publique du webhook, le serveur relit sa clé privée depuis la base
 * et déchiffre.
 *
 * La clé maître doit exister avant l'import : webhookCrypto refuse de se
 * charger sans elle, d'où l'import dynamique.
 */

let mod: typeof import('./webhookCrypto.js');

beforeAll(async () => {
  // Clé dédiée au test : l'environnement de développement peut en porter une
  // qui ne décode pas sur 32 octets, ce que le contrôle de longueur au
  // chargement du module ne détecte pas.
  process.env.SYNCO_WEBHOOK_MASTER_KEY = crypto.randomBytes(32).toString('base64');
  mod = await import('./webhookCrypto.js');
});

describe('stockage de la clé privée du webhook', () => {

  // AES-GCM sans tag d'authentification : `decipher.final()` lève
  // systématiquement, donc la clé privée était écrite en base sans jamais
  // pouvoir être relue — tout webhook E2EE répondait « Failed to decrypt ».
  test('une clé privée chiffrée se relit à l\'identique', async () => {
    const { privateKey } = await mod.generateECDHKeyPair();
    const stored = await mod.encryptPrivateKey(privateKey);

    expect(await mod.decryptPrivateKey(stored.encrypted, stored.iv)).toBe(privateKey);
  });

  test('un chiffré altéré est rejeté (authentification GCM)', async () => {
    const { privateKey } = await mod.generateECDHKeyPair();
    const stored = await mod.encryptPrivateKey(privateKey);
    const [ciphertext, tag] = stored.encrypted.split('.');

    // On bascule un bit sur les octets décodés : altérer un caractère base64
    // « au hasard » peut retomber sur le même octet et ne rien changer.
    const bytes = Buffer.from(ciphertext!, 'base64');
    bytes[0] ^= 0xff;
    const flipped = bytes.toString('base64');

    expect(mod.decryptPrivateKey(`${flipped}.${tag}`, stored.iv)).rejects.toThrow();
  });

  test('un chiffré sans tag est refusé avec un message explicite', async () => {
    expect(mod.decryptPrivateKey('c2FsdXQ=', Buffer.alloc(16).toString('base64')))
      .rejects.toThrow(/sans tag GCM/);
  });

});

describe('E2EE de bout en bout', () => {

  test('un message chiffré par un service externe est déchiffré par le serveur', async () => {
    // Serveur : création du webhook E2EE
    const webhookKeys = await mod.generateECDHKeyPair();
    const stored = await mod.encryptPrivateKey(webhookKeys.privateKey);

    // Service externe : clé éphémère, secret partagé, dérivation, AES-256-GCM
    const sender = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const shared = crypto.diffieHellman({
      privateKey: crypto.createPrivateKey(sender.privateKey),
      publicKey: crypto.createPublicKey(webhookKeys.publicKey)
    });

    const salt = crypto.randomBytes(16);
    const aesKey = crypto.createHmac('sha256', salt).update(shared).digest().subarray(0, 32);

    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    let ciphertext = cipher.update('déploiement terminé', 'utf8', 'base64');
    ciphertext += cipher.final('base64');

    const payload = {
      content: ciphertext,
      nonce: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      salt: salt.toString('base64'),
      senderPublicKey: sender.publicKey
    };

    // Les champs transmis doivent tenir dans les bornes du schéma Zod de
    // réception (webhookValidation.ts), sinon la requête est rejetée en 400
    // avant d'atteindre le déchiffrement.
    expect(payload.senderPublicKey.length).toBeLessThanOrEqual(512);
    expect(payload.salt.length).toBeLessThanOrEqual(64);
    expect(payload.tag.length).toBeLessThanOrEqual(64);
    expect(payload.nonce.length).toBeLessThanOrEqual(64);

    // Serveur : réception
    const ourPrivateKeyPem = await mod.decryptPrivateKey(stored.encrypted, stored.iv);
    const derived = mod.deriveWebhookAESKeyFromECDH(
      ourPrivateKeyPem,
      payload.senderPublicKey,
      payload.salt
    );

    const clear = await mod.decryptMessage(
      payload.content,
      payload.nonce,
      payload.tag,
      derived.toString('base64')
    );

    expect(clear).toBe('déploiement terminé');
  });

});
