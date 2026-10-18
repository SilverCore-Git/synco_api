import { prisma } from '@/lib/prisma.js';
import { actionProofMessage, type ProofAction } from '@/services/e2eeV4Service.js';

/** Ajoute à `body` la preuve de possession de l'identité, comme le fait synco_app (tests uniquement). */
export async function withProof<T extends Record<string, unknown>>(signKey: CryptoKey, userId: string, action: ProofAction, body: T): Promise<T & { proof: string }> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { encryptedPrivateKey: true } });
  const message = new TextEncoder().encode(await actionProofMessage(userId, action, user?.encryptedPrivateKey ?? '', body));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKey, message);
  return { ...body, proof: Buffer.from(sig).toString('base64') };
}
