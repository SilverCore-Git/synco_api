import crypto from 'node:crypto';

// ============================================
// Constantes
// ============================================

const TOKEN_LENGTH = 24; // 24 caractères pour le token URL
const SECRET_LENGTH = 36; // 36 caractères pour le secret HMAC
const CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

// ============================================
// Génération de tokens et secrets aléatoires
// ============================================

/**
 * Génère une chaîne aléatoire sécurisée (CSPRNG)
 */
function generateRandomString(length: number): string {
  let result = '';
  const buffer = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    result += CHARSET.charAt(buffer[i] % CHARSET.length);
  }
  return result;
}

/**
 * Génère un token unique pour l'URL du webhook
 * Format: 24 caractères alphanumériques (base62)
 */
export function generateToken(): string {
  return generateRandomString(TOKEN_LENGTH);
}

/**
 * Génère un secret pour la signature HMAC
 * Format: 36 caractères alphanumériques (base62)
 */
export function generateSecret(): string {
  return generateRandomString(SECRET_LENGTH);
}

/**
 * Génère un timestamp actuel en millisecondes
 */
export function generateTimestamp(): string {
  return Date.now().toString();
}

// ============================================
// Signature HMAC-SHA256
// ============================================

/**
 * Calcule le condensé HMAC-SHA256 hexadécimal d'une requête.
 * C'est cette valeur seule que porte le champ `v1=` de l'en-tête.
 */
function computeSignatureHex(timestamp: string, body: string, secret: string): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(timestamp + body);
  return hmac.digest('hex');
}

/**
 * Crée une signature HMAC-SHA256
 * Format: t=<timestamp>,v1=<signature_hex>
 */
export function createSignature(timestamp: string, body: string, secret: string): string {
  return `t=${timestamp},v1=${computeSignatureHex(timestamp, body, secret)}`;
}

/**
 * Vérifie une signature HMAC-SHA256.
 *
 * `signature` est le condensé hexadécimal seul — ce que renvoie
 * `parseSignature()` dans son champ `signature` — et non l'en-tête complet.
 * La comparer à la sortie de `createSignature()` (qui préfixe `t=…,v1=`)
 * confrontait 64 octets à 95 : `timingSafeEqual` lève alors, l'exception
 * était avalée, et TOUTE signature valide était rejetée.
 */
export function verifySignature(
  signature: string,
  timestamp: string,
  body: string,
  secret: string
): boolean {
  try {
    const expected = computeSignatureHex(timestamp, body, secret);
    const received = Buffer.from(signature, 'utf8');
    const reference = Buffer.from(expected, 'utf8');

    // `timingSafeEqual` exige des longueurs égales : on écarte d'abord le cas
    // trivial, la longueur du condensé n'étant pas un secret.
    if (received.length !== reference.length) return false;

    return crypto.timingSafeEqual(received, reference);
  } catch {
    return false;
  }
}

/**
 * Parse la signature du header X-Synco-Signature
 * Retourne { timestamp, signature } ou null si invalide
 */
export function parseSignature(header: string | undefined): { timestamp: string; signature: string } | null {
  if (!header) return null;
  const match = header.match(/^t=(\d+),v1=([a-f0-9]+)$/);
  if (!match) return null;
  return {
    timestamp: match[1],
    signature: match[2]
  };
}

/**
 * Valide que le timestamp n'est pas trop ancien (protection anti-replay)
 * @param timestamp - Timestamp en millisecondes
 * @param maxAgeMs - Âge maximum autorisé (default: 5 minutes)
 */
export function validateTimestamp(timestamp: string, maxAgeMs: number = 300000): boolean {
  const ts = parseInt(timestamp, 10);
  if (isNaN(ts)) return false;
  const age = Date.now() - ts;
  return age >= 0 && age <= maxAgeMs;
}

// ============================================
// Validation de sécurité
// ============================================

/**
 * Valide qu'un token a le bon format (alphanumérique, bonne longueur)
 */
export function isValidTokenFormat(token: string): boolean {
  return token.length === TOKEN_LENGTH && /^[A-Za-z0-9]+$/.test(token);
}

/**
 * Valide qu'un secret a le bon format
 */
export function isValidSecretFormat(secret: string): boolean {
  return secret.length === SECRET_LENGTH && /^[A-Za-z0-9]+$/.test(secret);
}

/**
 * Hash un secret pour le stockage (SHA-256)
 * Utilisé si on veut stocker une version hashée pour comparaison
 */
export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

// ============================================
// Utilitaires pour Express
// ============================================

const MAX_RAW_BODY_BYTES = Number(process.env.WEBHOOK_MAX_BODY_BYTES) || 1024 * 1024;

/**
 * Middleware helper pour extraire le raw body (nécessaire pour la vérification HMAC)
 * Doit être appelé AVANT express.json() pour les routes webhook
 */
export function extractRawBody() {
  return (req: any, res: any, next: any) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;

    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_RAW_BODY_BYTES) {
        aborted = true;
        res.status(413).json({ success: false, error: 'Payload too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      const body = Buffer.concat(chunks).toString('utf8');
      req.rawBody = body;
      try {
        req.body = body ? JSON.parse(body) : {};
      } catch {
        req.body = {};
      }
      next();
    });

    req.on('error', () => {
      if (!aborted) next();
    });
  };
}
