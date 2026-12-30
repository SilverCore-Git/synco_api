import { z } from 'zod';

/** Copie de clé scellée au format post-quantique `pq1:` (ML-KEM-1024, spéc v5 §5). Tout le reste est RSA-OAEP. */
export const isPqSealed = (sealed: unknown): boolean => typeof sealed === 'string' && sealed.startsWith('pq1:');

const B64 = '[A-Za-z0-9+/]+={0,2}';
/** `pq1:` + b64(kem_ct 1 568 ‖ iv 12 ‖ chiffré 32 ‖ tag 16) : longueur fixe pour une clé de 32 octets. */
export const PQ_SEALED_KEY_LENGTH = 2_176;

/**
 * Clé de 32 octets scellée pour un compte : RSA-OAEP-SHA256 (256 à 512 octets, comptes d'avant la v5) ou `pq1` (compte v5).
 * Contrôle de forme seulement : l'API ne peut pas ouvrir le scellé.
 */
export const sealedKeySchema = z.union([
    z.string().min(200).max(1_400).regex(new RegExp(`^${B64}$`)),
    z.string().length(PQ_SEALED_KEY_LENGTH).regex(new RegExp(`^pq1:${B64}$`)),
]);
