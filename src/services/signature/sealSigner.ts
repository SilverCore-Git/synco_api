import { buildDetachedCms, webCryptoSigner } from '@embedpdf/core-signature';
import type { SignatureConfig, SealHash } from './signatureConfig.js';

/**
 * Cachet Synco : signe une empreinte de PDF, jamais le PDF (E_SIGNATURE_FEATURE.md §5.1).
 *
 * Rend un CMS CAdES-B détaché (PAdES, `/SubFilter /ETSI.CAdES.detached`) : content-type,
 * message-digest = l'empreinte reçue, signing-certificate-v2, chaîne du cachet. Le client le
 * contrôle contre ce qu'il a préparé (`verifyForCompletion`) avant de l'installer : un CMS
 * faux ne peut pas entrer dans le document.
 *
 * Point d'extension pour un HSM/KMS : remplacer `webCryptoSigner` par un `RawSigner` distant.
 */

export const DIGEST_LENGTHS: Record<SealHash, number> = { sha256: 32, sha384: 48, sha512: 64 };

/** Plafond annoncé au client pour la place réservée au CMS (chaîne de 4 certificats au plus). */
export const SEAL_MAX_CMS_BYTES = 16 * 1024;

export async function sealDigest(config: SignatureConfig, digest: Uint8Array, algorithm: SealHash): Promise<Uint8Array> {
    if (digest.length !== DIGEST_LENGTHS[algorithm]) throw new Error('empreinte de longueur inattendue');
    const signer = webCryptoSigner({
        privateKey: config.sealKey,
        certificateChain: config.certificateChain,
        ...(config.sealAlgorithm === 'ECDSA' ? { hash: config.sealHash } : {}),
    });
    return buildDetachedCms({ digest, hash: algorithm, profile: 'cades-b', signer });
}
