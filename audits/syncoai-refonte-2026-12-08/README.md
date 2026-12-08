# Revue de sécurité adverse finale (L20) — refonte Synco AI — 8 décembre 2026

> **Date** : 2026-12-08
> **Périmètre** : branches `feature/syncoai-refonte` de `synco_ai_runtime` (`01c1b3d`), `synco_api` (`40892f5`), `synco_app` (`8f52568`), `Synco_AI_Gateway` (`0c343b5`), `synco_admin` (`244a9bc`).
> **Méthode** : revue de code boîte blanche, ciblée, sans exécution. Elle a porté (1) sur les 17 points notés en route
> (`.claude/prompts/syncoai_refonte/lots/L20_points_notes.md`), puis (2) sur les cinq angles de L20 §1, **seulement aux jonctions
> entre lots**, que les revues par lot ne voyaient pas. Les revues par lot n'ont pas été refaites. Aucun test, aucune
> attaque réseau, aucune écriture en base.
> **Référentiel** : `.claude/prompts/syncoai_refonte/03_securite.md` (adversaires §2, invariants §4).
> **Auditeur** : Claude Code (Opus), à la demande du propriétaire des dépôts.

## Résumé

**5 failles confirmées : 1 critique (hors code de la refonte, à confirmer), 2 hautes, 2 basses.**

| ID | Gravité | Titre | Composant | Fichier principal | Bloquant avant production |
|---|---|---|---|---|---|
| [SR1](./SR1-decision-confirm-en-clair-forgeable-par-le-serveur.md) | 🟠 Haute | La décision `confirm` est en clair : le serveur valide un envoi web retenu par la garde de fuite | runtime + API + app | `synco_ai_runtime/crates/runtime-protocol/src/client.rs:161-169`, `crates/worker/src/agent.rs:1020-1027` | **Oui** : contredit 03 §2 (le serveur ne doit pas lire le contenu) |
| [SR2](./SR2-mandataire-llm-contenus-par-url-non-filtres.md) | 🟠 Haute | Mandataire LLM : les blocs `image`/`document` par URL ne sont pas filtrés, le fournisseur joint un hôte arbitraire | runtime (superviseur) | `synco_ai_runtime/crates/supervisor/src/sandbox/proxy.rs:409-446` | **Oui** : rouvre la classe de L17-anthropic I1 (point 15) |
| [SR3](./SR3-secrets-du-panel-admin-versionnes.md) | 🔴 Critique (à confirmer) | `synco_admin/api/.env` est versionné et poussé (secret admin Keycloak, base, clés) | synco_admin | `synco_admin/api/.env` | **Oui** si les valeurs sont actives : rotation d'abord |
| [SR4](./SR4-course-index-de-recherche-suppression-de-message.md) | 🟢 Basse | Une entrée d'index de recherche survit à la suppression concurrente de son message | API | `synco_api/src/services/searchIndexCleanup.ts:39-42` | Non |
| [SR5](./SR5-accord-de-modele-once-orphelin.md) | 🟢 Basse | Un accord de modèle « une fois » reste servi après la révocation de « toujours », et l'utilisateur ne peut pas le voir | API | `synco_api/src/services/ai/modelGrants.ts:140-166` | Non |

## Les 17 points notés

| # | Point | Verdict | Preuve |
|---|---|---|---|
| 1 | `max_life` des connexions du relais sans test | **Confirmé, dette de test** (pas une faille). Les tests « connexions muettes » couvrent le délai des en-têtes, pas `max_life`. Le mandataire LLM n'a ni `max_life` ni délai d'en-têtes, mais ses places sont par worker, donc il ne pénalise que lui-même | `supervisor/src/sandbox/web_proxy.rs:1534-1556` ; tests `web_proxy/tests.rs:635`, `cdn_proxy/tests.rs:550` ; `proxy.rs:486-512` |
| 2 | Abandon du CAS du commit de rotation non couvert | **Confirmé, dette de test**. Le CAS est en place, mais `rotation_lost` n'est testé que par l'échec du bail (`done.count`), pas par `cas.count !== 1` | `synco_api/src/services/keyRotation/keyRotationService.ts:450-451` ; `keyRotation.db.test.ts:106-108` |
| 3 | `/ai/tools/:name/execute` exécute un outil `ask` sans plan | **Infirmé comme faille** : la route sert le moteur piloté par le navigateur, avec le jeton de l'utilisateur et ses propres permissions, et la confirmation des outils mutants se fait côté client (`clientAgent.ts:206-214`). Limite : la `toolPolicy` de l'org (portée « runtime ») ne s'y applique pas | `synco_api/src/routes/aiChat.ts:325-359` |
| 4 | Audience du jeton imposée seulement si `KEYCLOAK_CLIENT_ID` est défini | **Infirmé en production** : le démarrage échoue sans la variable. Reste hors production : le jeton du client public du panel est accepté par toute l'API. En production, il ne passe que si le client du panel reçoit l'audience de l'app par un mapper, et il vaut alors sur toute l'API (même utilisateur, pas d'élévation) | `synco_api/src/index.ts:147-159`, `middleware/authMiddleware.ts:71`, `websocket/ws.ts:118` |
| 5 | Course de l'index de recherche | **Confirmé** → [SR4](./SR4-course-index-de-recherche-suppression-de-message.md) | |
| 6 | Cadre du panel admin non responsive | Hors sécurité | |
| 7 | Commit intermédiaire R5 `9f26a85` qui ne compile pas | Hors sécurité (bisect seulement) | |
| 8 | Compactage × plafond de 20 pièces jointes | **Partiellement couvert** : D5 (`0b3c428`) teste compactage et pièces jointes (taille, non-troncature), mais pas le plafond de 20. Pas une faille | `crates/worker/tests/steps_compaction.rs` |
| 9 | Enfant en file refusé après retrait de `subagents` | **Code correct, test absent** | `supervisor/src/children.rs:842-846` |
| 10 | Aucun sous-agent réel de bout en bout | **Confirmé, recette manuelle** (checklist L20 §2) | |
| 11 | `pendingToolCall` : champs en clair, AAD constante, `answer` sans nonce | **Confirmé et aggravé** : la décision `confirm` elle-même n'est pas authentifiée → [SR1](./SR1-decision-confirm-en-clair-forgeable-par-le-serveur.md). `answer` est chiffré sous `answer:{tcid}`, mais sans liaison à l'appel affiché (même correctif) | `worker/src/transcript.rs:376-428` |
| 12 | Accord « une fois » orphelin | **Confirmé** → [SR5](./SR5-accord-de-modele-once-orphelin.md) | |
| 13 | Quota `strong` : seul le routage est plafonné | **Confirmé, limite de coût** (pas de franchissement de frontière). Plafond par tour `max_strong_tokens_per_turn` côté superviseur, absent = illimité | `supervisor/src/workers.rs:222-241` |
| 14 | Blocs `thinking` signés en mémoire ; quota `/test-key` par instance | **Confirmé, limites à documenter** : perte de continuité au redémarrage. Le quota est contournable en multi-instance, mais `/test-key` exige déjà la politique et le type permis | `synco_api/src/routes/aiPersonalProviders.ts:144-167` |
| 15 | Outils serveur des fournisseurs via le mandataire | **Corrigé pour `tools[]` et les champs de premier niveau, tous fournisseurs** (`proxy.rs:386-433`). **Non corrigé pour les contenus par URL** → [SR2](./SR2-mandataire-llm-contenus-par-url-non-filtres.md) | |
| 16 | Rejeu d'une ancienne version d'un souvenir (pas de révision dans l'AAD) | **Limite de conception confirmée**, à documenter (le serveur peut rejouer ou faire réapparaître un souvenir chiffré valide). Revue mémoire I3 : même famille | |
| 17 | Questions ouvertes de `suivi.md` | **Épinglage TOFU des clés RSA des membres (L07 I5, PC8) : fait** (L05b `f6c6a6e`, L05c `2c2121e`, mandat v2 PC46). **Q21 / L03d (b)** (reset d'enveloppe sans accès au salon) : **corrigé** (`threadEnvelopeReset.ts:94-95`). Restent des limites à documenter : L09 I1 (phrase de passe en base64 sous le même `$HOME` que `keys.sealed`), L08 (a) (dashboard par mot de passe local seulement), Q20 (fenêtre ≤ 15 s sur `/tickets/llm`) | |

## Jonctions examinées sans faille

- **Push** : les notifications du runtime ont des corps fixes (« Synco AI a terminé. »), sans titre ni contenu (`synco_api/src/services/aiRuntime/conversationDeps.ts:141` et suivantes, `conversationLease.ts:483`).
- **Erreurs** : le worker n'écrit que des codes `&'static str` (`persist_inner`). Les refus du mandataire ne journalisent que le motif (`proxy.rs:826`), et les erreurs détaillées du flux sont chiffrées (`FieldName::ErrorDetail`).
- **Manifeste servi au runtime** : les drapeaux `mutating` / `sensitive` viennent du serveur (`worker/src/tools/mod.rs:143-154, 244-258`). Un serveur malveillant peut abaisser `ask` en `auto`, mais seulement pour des outils qu'il exécute lui-même (`server`) ou pour les quatre outils client du worker (`mod.rs:84-85`). La provenance web dépend du nom de l'outil, codé en dur (`web.rs:68`). Le risque résiduel est couvert par le correctif de SR1.
- **Jeton du panel** : voir le point 4.
- **Outils `web_*` par la route utilisateur** : catégorie `client`, refusés par `/ai/tools/:name/execute` (`services/ai/tools/web.ts:38,61`).

## Limites assumées à documenter (document sécurité de `synco_app/doc/securite/`)

1. Le contenu envoyé à un fournisseur cloud lui est lisible, et le fournisseur peut le journaliser (03 §2).
2. Souvenirs : pas de révision dans l'AAD. Le serveur peut rejouer une ancienne version ou faire réapparaître un souvenir supprimé (point 16).
3. Quota `strong` par tour seulement. Le mode autonome et les plans relèvent du risque accepté de 12 (PC57).
4. Blocs de raisonnement Anthropic en mémoire : un redémarrage en plein tour d'outils reprend sans eux.
5. Phrase de passe du runtime stockée par le pilote `file` de Podman : protection au repos affaiblie, option stricte disponible (L09 I1).
6. Le client du panel `synco-admin-privacy` reçoit l'audience de l'API : ses jetons valent sur toute l'API pour le même utilisateur.
7. Ce que le runtime a vu reste vu après révocation, et un runtime compromis expose les données des délégants (03 §2).

## Hors du champ de cette revue

Dashboard du runtime (relu par L08 et non rouvert), passerelle Ollama (L04), bac à sable noyau (L06). Aucune
reproduction dynamique : les verdicts reposent sur la lecture du code à la date et aux commits ci-dessus.
