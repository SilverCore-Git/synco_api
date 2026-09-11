import crypto from 'crypto';

/**
 * Génère une paire de clés ed25519 pour une RepoConnection et convertit la
 * clé publique au format `authorized_keys` OpenSSH (Node n'a pas de
 * conversion intégrée SPKI/DER -> wire-format OpenSSH).
 *
 * L'encodage SPKI/DER d'une clé publique Ed25519 est de taille fixe (44
 * octets : 12 octets de préfixe ASN.1 fixe pour cet algorithme + 32 octets
 * de clé brute) — on extrait donc simplement les 32 derniers octets.
 */
export function generateRepoConnectionKeyPair(comment: string): {
  publicKey: string;
  privateKey: string;
  keyFingerprint: string;
} {
  const { publicKey: publicKeyDer, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }) as unknown as { publicKey: Buffer; privateKey: string };

  if (publicKeyDer.length !== 44) {
    throw new Error(`Longueur SPKI Ed25519 inattendue : ${publicKeyDer.length} octets (44 attendus)`);
  }
  const rawPublicKey = Buffer.from(publicKeyDer.subarray(publicKeyDer.length - 32));

  const blob = buildOpenSshEd25519Blob(rawPublicKey);
  const publicKey = `ssh-ed25519 ${blob.toString('base64')} ${comment}`;
  // Même méthode que `ssh-keygen -lf` : SHA256 du blob wire-format complet.
  const keyFingerprint = `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;

  return { publicKey, privateKey, keyFingerprint };
}

function buildOpenSshEd25519Blob(rawPublicKey: Buffer): Buffer {
  const type = Buffer.from('ssh-ed25519');
  return Buffer.concat([uint32BE(type.length), type, uint32BE(rawPublicKey.length), rawPublicKey]);
}

function uint32BE(n: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(n, 0);
  return buf;
}
