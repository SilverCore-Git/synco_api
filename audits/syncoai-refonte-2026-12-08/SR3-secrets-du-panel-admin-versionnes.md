# SR3 — `synco_admin/api/.env` versionné et poussé : identifiants d'administration Keycloak, base et clés de chiffrement dans l'historique Git

|  |  |
|---|---|
| **Gravité** | 🔴 Critique si les valeurs sont actives (à confirmer), sinon basse |
| **Angle** | Fuites (découverte fortuite, **hors du code de la refonte**) |
| **Composant** | `synco_admin` (dépôt `SilverCore-Git/synco_admin`) |
| **Fichiers** | `synco_admin/api/.env` (suivi par Git ; ajouté par `52644d9` du 2026-06-13, modifié par `764faa3`) ; présent sur `origin/main` et sur `feature/syncoai-refonte` |
| **Statut** | 🆕 Même nature que [FX11](../fix_audit_pentest_full_2026-10-01/FX11-env-production-dans-l-historique-git.md) (synco_app), sur un autre dépôt |

---

## Description

`git ls-files` liste `api/.env`, et le fichier figure sur `origin/main`. Il contient au moins les variables suivantes
(valeurs non recopiées ici) :

- `DATABASE_URL`, `PRISMA_FIELD_ENCRYPTION_KEY` ;
- `KEYCLOAK_URL` (domaine de production), `KEYCLOAK_REALM`, `KEYCLOAK_ADMIN_CLIENT_ID`, `KEYCLOAK_ADMIN_CLIENT_SECRET` ;
- `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `FM_ENCRYPT_KEY`.

La visibilité du dépôt n'a pas pu être vérifiée (pas de `gh` dans l'environnement). Le hook `check-secrets` ne
protège que les nouveaux commits, pas l'historique.

## Scénario d'attaque

Toute personne qui lit le dépôt (collaborateur, fuite d'un clone, dépôt rendu public par erreur) obtient :

1. le secret du client d'administration Keycloak : avec un rôle `realm-admin` ou `manage-users`, elle crée,
   modifie ou usurpe des comptes du realm Synco. L'accès à synco_api et au panel RGPD suit, puisque
   `username == email` ;
2. la clé de chiffrement des champs Prisma et l'URL de la base : avec un accès réseau à la base, elle déchiffre
   les champs protégés ;
3. le secret LiveKit : elle émet des jetons d'appel pour n'importe quelle salle.

## Impact

Compromission du fournisseur d'identité, donc de toutes les autorisations côté API. Aucune protection E2EE n'est
contournée directement (AK et clés d'identité restent sur les appareils), mais un compte usurpé peut recevoir
les futures clés de salon.

## Correctif proposé

1. **Rotation immédiate** de chaque secret encore valable (secret du client Keycloak, clé LiveKit, mot de passe
   de la base). Pour `PRISMA_FIELD_ENCRYPTION_KEY` et `FM_ENCRYPT_KEY`, rechiffrer avec une nouvelle clé si ces
   clés servent en production.
2. `git rm --cached api/.env`, puis ajouter `api/.env` au `.gitignore` et fournir un `api/.env.example`, qui existe déjà.
3. Réécrire l'historique (`git filter-repo`) seulement après la rotation, et prévenir les détenteurs de clones.
4. Installer le pre-commit `check-secrets` sur `synco_admin` s'il n'y est pas.

## Test à ajouter

- CI de `synco_admin` : une étape qui échoue si `git ls-files` contient un `.env` autre que `*.env.example`.
- Lancer `check-secrets` sur tout l'arbre (pas seulement sur l'index) dans la CI.
