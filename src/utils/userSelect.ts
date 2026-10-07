/**
 * Projection publique d'un `User`.
 *
 * `encryptedPrivateKey`, `keyIv` et `pinSalt` ne doivent JAMAIS quitter le
 * serveur pour quelqu'un d'autre que leur propriétaire : le décorateur
 * `/// @encrypted` du schéma Prisma ne protège qu'au repos, et
 * `prisma-field-encryption` déchiffre de façon transparente à la lecture — un
 * `include: { user: true }` renvoie donc ces valeurs en clair au client.
 *
 * `email` en est également absent : il n'est nécessaire qu'à l'annuaire
 * intra-organisation, qui le projette explicitement.
 *
 * À utiliser partout où un `User` part dans une réponse HTTP ou dans un
 * `io.emit()` — cf. audits C5 (11/09), P1 et P2 (20/09), qui sont trois
 * récurrences du même `include: { user: true }`.
 */
export const PUBLIC_USER_SELECT = {
  id: true,
  name: true,
  pseudo: true,
  avatarUrl: true,
  job: true,
  description: true,
  publicKey: true,
  publicSignKey: true, // FC4 §2 : clé d'identité de signature, même statut public que publicKey
  createdAt: true,
} as const;
