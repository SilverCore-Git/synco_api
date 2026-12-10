# Synco AI — Mode agentique : étapes, sous-agents, ressources, mémoire, prompt, choix du modèle, fournisseurs personnels

Statut : **figé par L17-spec (2026-12-01)** après la porte F (PC131 à PC139), complété par PC140 à PC151 (questions Q1-Q7 tranchées, configuration de l'org par la conversation). Conçu par L16, figé sur `syncoai/L17-spec`. Aucun code : chaque sous-lot de L17 réalise une partie (§5).

**Document qui fait foi : `docs/plan/15-agentique.md` dans le dépôt `synco_ai_runtime`** (avec ses amendements de 03, 04, 05, 06, 07, 08, 09, 10, 12 et les vecteurs `docs/plan/vectors/prompt-cases.json`, `memory-envelope.json`). Ce résumé n'en reprend que la part côté `synco_api` ; en cas d'écart, le document du runtime l'emporte.

## 1. Ce que l'utilisateur voit

- **Étapes** : une carte « Étapes » en tête du tour en cours (outil interne `update_steps`, 20 étapes au plus), « étape 3/7 » dans le dock. Informatif : seul le plan d'action engage l'org.
- **Sous-tâches** (D8-1 = C, PC131-PC132) : l'agent lance des sous-agents qui ont **au plus ses droits** : ils lisent, cherchent, exécutent un outil `auto` comme lui (10 au plus), et ne modifient l'org que par le plan que l'utilisateur valide (ou les règles du mode autonome). Jamais à la fois clés E2EE et web, profondeur 1, plafonds, budget du parent, aucune relance automatique. Carte « Sous-tâche » (titre, profil, modèle, état, durée, tokens, actions exécutées). Runtime seulement (D8-2 = A).
- **Ressources** : références épinglées (`@`, « Demander à Synco AI », « Joindre »), 20 au plus, lues à la demande avec les droits actuels. **MP** (D8-6 = B, PC137) : l'appareil en copie un extrait (200 messages, 64 Kio) dans la conversation après un avertissement à chaque jointure ; la clé du MP n'est jamais déléguée.
- **Mémoire** (D8-3 = B, D8-4 = B) : un souvenir n'existe que si l'utilisateur clique « Retenir » (≤ 500 caractères, 100 par utilisateur et par org), chiffré de bout en bout sous `MK` ; effacé 1 an après sa dernière modification (bouton « Garder ») et au départ de l'org. Onglet « Mémoire », « Mes données ».
- **Choix du modèle** (D8-5 = C, PC136) : Synco choisit automatiquement, pour chaque sous-tâche, entre les modèles listés par l'admin pour le fournisseur de la conversation (économique, habituel, puissant). Le tour principal garde le modèle choisi par l'utilisateur (PC141). Si l'agent veut un **autre fournisseur ou modèle** pour une sous-tâche, une carte demande l'accord de l'utilisateur (« une fois », « pour cette conversation », « toujours autoriser » révocable, « refuser » → repli ; PC140, PC151).
- **Fournisseurs personnels** (PC138) : si l'admin l'autorise, un membre ajoute ses propres fournisseurs (avertissement si cloud) ; les admins voient la liste et peuvent bloquer ; blocage ou retrait de l'autorisation → clé effacée tout de suite, le membre voit « Fournisseur interdit par l'administrateur de votre organisation » (PC145).
- **Configuration par la conversation** (PC147-PC150) : Synco AI lit les réglages et propose tout changement (modules, réglages généraux, fournisseurs, politiques IA, mode autonome) que l'utilisateur a le droit de faire ; exécuté par l'appareil après validation, même en mode autonome ; hausses des pouvoirs de l'agent en rouge ; clés d'API par une carte de saisie sécurisée, jamais au modèle ; clé collée dans le chat masquée et non envoyée.

## 2. Ce qui change côté synco_api

### Modèles Prisma (`prisma db push` laissé à l'utilisateur)
- `AiMemoryKey { userId, orgId, mkVersion, encryptedKey, commitment, signature, createdAt }` : `MK` scellée RSA-OAEP pour l'utilisateur, enveloppe FC4 de contexte `aimem:<orgId>:<userId>`.
- `AiMemoryEntry { id, userId, orgId, mkVersion, content, length, createdAt, updatedAt, expiresAt }` : `content` = `gcm1` sous `MK`, AAD `aimem:<orgId>:<userId>:<id>:memory`, `id` tiré par l'appareil.
- `AiPersonalProvider { id, orgId, userId, kind, label, config, apiKey, warningVersion, blockedAt, blockedBy, withdrawnAt, createdAt, updatedAt }` : `label`, `config`, `apiKey` en `/// @encrypted` (même chiffrement de champ que `Organization.aiProviderKeys`, table dédiée PC144), 5 par membre ; `apiKey = null` au blocage et au retrait (PC145).
- `AiModelGrant { id, orgId, userId, sessionId?, provider, modelId, scope, toolCallId, consumedAt, createdAt }` (relation facultative `AiChatSession`, cascade) : autorisations d'un autre fournisseur ou modèle, écrites par l'appareil seulement ; `scope` ∈ `once`, `conversation`, `always` (PC151 : `sessionId` nul, lié à un fournisseur et un modèle, révocable, effacé à la désactivation ou au blocage par l'admin et au départ de l'org).
- Aucun `@relation` vers `User` ni `Organization` : effacements explicites (départ, compte, org). Formes exactes : runtime `docs/plan/07` §12, §13 et §14.

### aiConfig (lecture de l'ancien format, écriture du nouveau)
- `AiProviderEntry.lightModelId?`, `strongModelId?` : absents = `modelId`. `GET /llm-policy` les renvoie (un runtime ancien les ignore).
- `runtime.limits.maxSubagentsPerTurn` (8, 0 = désactivé), `maxStrongTokensPerTurn` (100 000).
- `personalProviders: { allowedKinds }` : conservé par `normalizeAiConfig` comme `runtime` ; `null` explicite le retire.

### Routes et contrats
- Mémoire (`/api/orgs/:orgId/ai/memory`) : `GET/POST /key`, `GET /entries`, `PUT /entries/:id`, `POST /entries/:id/keep`, `DELETE /entries/:id`, `DELETE /` ; lecture runtime `GET /api/runtime/v1/conversations/:sessionId/memory` ; **aucune écriture par le runtime**. Délégation : nouveau `kind` `memory` (`ref` = `userId` du délégant, version = `mkVersion`).
- Fournisseurs personnels (`/api/orgs/:orgId/ai/personal-providers`) : membre (liste, ajout, modification, suppression, `/:id/secret` pour `custom`) ; admin propriétaire ou `ORG_AI` (`/admin` paginé, `/:id/block`, `/:id/unblock`) ; `POST /ai/chat` accepte `provider: "personal:<id>"` (types cloud). Jamais en régime `runtime` (D1, question Q4).
- Politiques (12 §11.1) : `subagents` et `agent_memory` deviennent actives ; nouvelle `personal_ai_providers` ; **toutes trois fermées par défaut** (PC146).
- Autorisations de modèle : `POST/DELETE /api/orgs/:orgId/ai/sessions/:sessionId/model-grants` (propriétaire, `scope: always` permis) ; `GET/DELETE /api/orgs/:orgId/ai/model-grants[/:id]` (liste et révocation des accords `always`) ; runtime `GET …/conversations/:sessionId/model-grants`, `POST …/model-grants/:id/consume` (aucune création par le runtime).
- Configuration par la conversation (plan 15 §13, 12 §4.2 bis) : outil `read_org_settings` (jamais de clé) ; nouveaux `kind` de plan `org.settings.update`, `org.modules.update`, `org.ai.config.update`, `org.ai.policy.update`, `org.ai.key.set`, `org.ai.personal_provider.block`, `personal_provider.upsert|delete|key.set`, `ai.self.opt_in`, exécutés par l'appareil, sensibles ; `POST …/plans` refuse `403 permission_required` ; un champ de clé dans les arguments → `plan_invalid`. Catalogue L14 : EX-5 levée, EX-4 levée pour les politiques IA et l'adhésion au mode autonome (mise à jour du fichier par L17-conf). `AiFeaturePolicyEvent.type` + `provider_blocked`, `provider_unblocked`.
- Boîte de réception : `message` accepte `attachments` (`gcm1` sous `CK` : `contextRefs`, extrait de MP).
- Manifeste (L14) : `update_steps`, `spawn_subagent` (marqué `mayMutate`), `read_resource`, `search_in_resource`, `propose_memory` (non bloquant) ; sous-agents absents hors régime `runtime`.
- Prompt : source unique `src/ai/prompt/blocks.ts` (21 blocs, ordre et conditions figés par `prompt-cases.json`), `bun run ai:prompt` → `prompt-blocks.json` + empreinte, copié dans l'app et le runtime ; suppression de `getSystemPrompt`, `availableTools`, `getToolsSystemPrompt` ; bloc confidentialité réécrit.
- Catalogue RGPD (`src/privacy/catalog.ts`) : `ai.memory` (ref 76), `ai.memoryKeys` (ref 77), `ai.personalProviders` (ref 78), `ai.modelGrants` (ref 79, « Mes données » : fournisseurs autorisés pour vos sous-tâches) ; notes de `ai.sessions` (extraits de MP, fournisseur personnel).

## 3. Invariants de sécurité (chacun aura son test, plan §8)

- Un enfant ne reçoit jamais `CK`, `MK`, ni une clé hors de ses `refs` ou de la délégation du parent ; jamais à la fois clés E2EE et web ; outils ⊆ parent ∩ profil ; jamais `spawn_subagent`, outil interactif, `create_thread`, `send_file`, `propose_memory`.
- Un enfant ne dépose jamais de plan ; un outil `ask` ou sensible n'est jamais exécuté par un enfant ; au plus 10 outils `auto` par enfant ; routes hors liste fermée refusées, enfant tué.
- `spawn_subagent` interrompu → `unknown_outcome`, jamais relancé ; tuer le parent tue ses enfants ; tokens des enfants imputés au parent.
- Le mandataire refuse un `model` hors `{ main, light, strong }` du fournisseur de la conversation (`proxy_model_forbidden`).
- Aucun souvenir écrit sans action de l'appareil ; une enveloppe `MK` ou un souvenir déplacés vers un autre utilisateur, une autre org ou une autre ligne ne s'ouvrent pas.
- Fournisseur personnel refusé sans politique, bloqué, retiré, d'un autre membre ou d'une autre org ; l'API n'appelle jamais l'adresse d'un membre ; la clé n'est jamais montrée à un admin, et elle est effacée au blocage ou au retrait.
- Un enfant n'utilise un autre fournisseur ou modèle qu'avec une autorisation de l'utilisateur ; aucune route du runtime n'en crée ; un accord révoqué n'est plus lu ; un accord `always` ne couvre jamais un autre fournisseur ou modèle.
- Configuration : refus sans la permission de l'utilisateur ; jamais exécutée sans son clic, même en mode autonome ; clé jamais dans le transcript ni au modèle ; toute hausse de pouvoir signalée en rouge.
- Aucune borne ne dépend du nombre de membres (orgs de 1 000 membres et plus).

## 4. Questions

Q1 à Q7 tranchées : PC140 (autre fournisseur sur autorisation de l'utilisateur), PC141 (pas de choix automatique pour le tour principal), PC142 (l'autre personne d'un MP n'est pas prévenue en v1), PC143 (fournisseurs personnels pas en runtime), PC144 (table dédiée), PC145 (clés effacées tout de suite), PC146 (nouvelles politiques fermées par défaut). Q8 tranchée par PC151 (« Toujours autoriser », révocable). Plus aucune question ouverte.

## 5. Découpage de L17 (PC139 ; plan §10)

1. L17-spec (fait). 2. {L17-prompt, L17-model+byok (un agent, revue Opus), L17-mem-api}. 3. {L17-steps+ctx, L17-res, L17-conf (Opus, revue sécurité)}. 4. L17-sub-rt. 5. {L17-sub-app, L17-mem-app, L17-mem-rt}. 6. L17-recette.

Part `synco_api` : L17-prompt (source du prompt), L17-model+byok (`orgAiConfig.ts`, `aiChat.ts`, `aiProxy.ts`, `llm-policy`, politiques, fournisseurs personnels, `db push`), L17-mem-api (mémoire, `db push`), L17-steps+ctx et L17-res (manifeste, boîte), L17-conf (`read_org_settings`, `kind` de réglage, permission au dépôt du plan, catalogue L14), L17-sub-rt (`mayMutate`). En vague 2, `schema.prisma`, `catalog.ts` et les fichiers de cycle de vie (`membershipRevocation.ts`, suppression de compte, `purgeTasks.ts`) reçoivent des ajouts disjoints des deux lots.

## 6. Points à surveiller

Sous-agents aux droits du parent : la quarantaine de la lecture seule est perdue (risque accepté, PC131) ; capacité du runtime avec les enfants (réserve de moitié des places) ; recherche sémantique non promise en arrière-plan ; en régime `server`, souvenirs et extraits de MP passent en clair par l'API (écrit sur « Mes données ») ; `read_support_ticket` du catalogue L14 incohérent avec la non-délégation des clés de support (hors L17).
