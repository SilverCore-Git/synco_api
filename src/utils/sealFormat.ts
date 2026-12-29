/** Copie de clé scellée au format post-quantique `pq1:` (ML-KEM-1024, spéc v5 §5). Tout le reste est RSA-OAEP. */
export const isPqSealed = (sealed: unknown): boolean => typeof sealed === 'string' && sealed.startsWith('pq1:');
