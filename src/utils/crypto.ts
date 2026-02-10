/**
 * UTILITAIRES - ENCRYPTION ET SÉCURITÉ
 * 
 * Fonctions utilitaires pour la gestion de la sécurité.
 * IMPORTANT: La logique principale de chiffrement E2EE se fait côté CLIENT.
 * Le serveur ne fait que relayer les payloads opaques chiffrés.
 */

/**
 * Valide un payload chiffré
 * 
 * Vérifications:
 * - Contenu non vide
 * - IV présent
 * - Format base64 valide
 */
export const validateEncryptedPayload = (
  encryptedContent: string,
  encryptionIV: string
): boolean => {
  try {
    // Vérifier que le contenu est en base64 valide
    const contentBuffer = Buffer.from(encryptedContent, "base64");
    const ivBuffer = Buffer.from(encryptionIV, "base64");

    // Vérifier les longueurs minimales
    // AES-256-GCM: IV minimum 12 bytes, contenu minimum 16 bytes
    if (contentBuffer.length < 16 || ivBuffer.length < 12) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
};

/**
 * Génère un nonce aléatoire pour AEAD (si utilisé côté serveur)
 * 
 * En production, c'est le CLIENT qui génère et gère les nonces.
 * Cette fonction est fournie pour les cas spéciaux.
 */
export const generateRandomNonce = (length: number = 16): string => {
  const buffer = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    buffer[i] = Math.floor(Math.random() * 256);
  }
  return buffer.toString("base64");
};

/**
 * Sanitize user input pour éviter les injections
 */
export const sanitizeInput = (input: string): string => {
  return input
    .trim()
    .replace(/[<>]/g, "") // Retirer les caractères dangereux
    .slice(0, 1000); // Limiter la taille
};

/**
 * Valide une clé publique PEM ou base64
 */
export const validatePublicKey = (publicKey: string): boolean => {
  try {
    // Vérifier si c'est du PEM valide
    if (publicKey.includes("-----BEGIN")) {
      return publicKey.includes("-----END");
    }

    // Vérifier si c'est du base64 valide
    Buffer.from(publicKey, "base64");
    return publicKey.length > 100;
  } catch {
    return false;
  }
};
