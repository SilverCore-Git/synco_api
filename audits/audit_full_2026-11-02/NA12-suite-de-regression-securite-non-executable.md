# NA12 — Suite de régression sécurité (`src/security`) non exécutable en l'état sur l'environnement de développement

|  |  |
|---|---|
| **Sévérité** | 🔵 Info |
| **OWASP** | API9:2023 — Improper Inventory Management |
| **CWE** | CWE-1068 — Inconsistency Between Implementation and Documented Design |
| **Fichiers** | [`src/security/*.db.test.ts`](../../src/security/) · [`src/security/pentest-2026-09-20.test.ts`](../../src/security/pentest-2026-09-20.test.ts) · [`prisma/schema.prisma`](../../prisma/schema.prisma) (`StoredFile.blobId`) |
| **CVSS 3.1** | — |
| **Statut** | ✅ constaté le 02/11/2026 |

---

## Description et localisation

État constaté en lançant `bun test src/security` sur la branche `audit/full-2026-11-02` (= `main`) :

| Fichier | Résultat | Cause |
|---|---|---|
| `pentest-2026-09-20.static.test.ts` | ✅ 43/43 | — |
| `pentest-2026-10-01.test.ts` (WebSocket) | ✅ 9/9 | — |
| `pentest-2026-10-01.db.test.ts` | ❌ échec au `beforeAll` | `users.publicSignKey` absent de la base de dev (P2022) |
| `fc4-key-signing.db.test.ts` | ❌ échec au `beforeAll` | idem |
| `pentest-2026-09-20.test.ts` | ❌ échec au `beforeAll` | idem |

Problèmes d'environnement rencontrés en chemin :

1. `node_modules` désynchronisé de `bun.lock` (`marked`, `nodemailer` manquants) : corrigé par `bun install --frozen-lockfile` ;
2. client Prisma généré périmé : corrigé par `bun run prisma:generate` ;
3. **schéma de la base de dev incompatible avec `schema.prisma`** : `prisma db push` refuse sans perte de données (colonne obligatoire `files.blobId` sur 15 lignes existantes, `encryptedFileKey`/`iv` devenus obligatoires sur 7 lignes `NULL`). Le passage au CDN E2EE n'a pas de migration pour les fichiers antérieurs.

Les tests DB sont précisément ceux qui démontrent les correctifs critiques des audits précédents : QA1-QA21 rejoués, révocation QA2/QW3, anti-escalade QA3/QA6, enveloppes FC4. Tant qu'ils ne tournent pas, une régression de ces correctifs passerait inaperçue. C'est exactement ce qui s'était produit au merge de la PR #24 et avec QA14.

## Impact

Pas de vulnérabilité directe. Perte de la capacité à détecter une régression des correctifs de sécurité. Pour cette campagne, les correctifs couverts par les tests DB n'ont **pas** pu être revérifiés dynamiquement (voir README, « État des correctifs »).

## Recommandation de remédiation

1. Écrire une vraie migration Prisma (`prisma migrate`) pour le passage au CDN : supprimer ou archiver les lignes `files` héritées, ou rendre `blobId` nullable avec un statut `legacy`.
2. Faire tourner `src/security` en CI sur une base PostgreSQL éphémère (service Docker), avec `prisma migrate deploy` en préalable. Échec bloquant pour tout merge sur `main`.
3. Documenter dans `vibe/guide.md` la séquence `bun install --frozen-lockfile && bun run prisma:generate && bun x prisma migrate deploy` avant `bun test`.
