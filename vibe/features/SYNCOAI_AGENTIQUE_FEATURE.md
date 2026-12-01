# Synco AI — Mode agentique : étapes, sous-agents, ressources, mémoire, prompt, modèle léger (L16)

Statut : **proposition de conception, à trancher à la porte F (D8)**. Aucun code. Rédigé le 2026-12-01 sur `syncoai/L16-agentique-conception`.

**Document qui fait foi : `docs/plan/15-agentique.md` dans le dépôt `synco_ai_runtime`.** Ce résumé n'en reprend que la part côté `synco_api` ; en cas d'écart, le document du runtime l'emporte. Tout ce qui touche aux routes, modèles et permissions est écrit **au conditionnel** : rien n'est figé avant L17-spec.

## 1. Ce que l'utilisateur voit

- **Étapes** : une carte « Étapes » en tête du tour en cours (outil interne `update_steps`, 20 étapes au plus), « étape 3/7 » dans le dock. Informatif : seul le plan d'action engage l'org.
- **Sous-tâches** : l'agent peut lancer des sous-agents en **lecture seule** (lire, chercher, résumer). Une carte « Sous-tâche » par enfant (titre, profil, palier du modèle, état, durée, tokens), flux en direct puis résultat. Pas de notification par enfant.
- **Ressources** : références épinglées à la conversation (`@`, « Demander à Synco AI », bouton « Joindre »), 20 au plus, lues **à la demande** avec les droits actuels de l'utilisateur. Une ressource n'élargit jamais la délégation.
- **Mémoire** : un souvenir n'existe que si l'utilisateur clique « Retenir » (texte ≤ 500 caractères, 100 au plus par utilisateur et par org). Onglet « Mémoire » dans les réglages IA (modifier, supprimer, tout effacer, interrupteur, « Garder »), mention « 3 souvenirs utilisés », présence dans « Mes données ».
- **Modèle léger** : l'admin peut désigner, par fournisseur, un modèle moins cher pour les lectures et résumés ; sans choix, le modèle habituel sert partout.

## 2. Ce qui changerait côté synco_api (conditionnel, à figer par L17)

### Modèles Prisma (proposés)
- `AiMemoryKey { userId, orgId, envelope… }` : clé `MK` (AES-256) par `(userId, orgId)`, enveloppée FC4, contexte lié `aimem:<orgId>:<userId>`.
- `AiMemoryEntry { id, userId, orgId, ciphertext, iv, createdAt, updatedAt, expiresAt }` : texte, catégorie et conversation d'origine **dans le chiffré** ; en clair seulement dates et longueur.
- `AiProviderEntry.lightModelId?` dans `aiConfig` : facultatif ; lecture de l'ancien format sans le champ (palier `light` = `main`), écriture du nouveau.
- Aucun modèle pour les étapes, ressources ni sous-agents : tout reste dans le transcript chiffré sous `CK` (`ai.sessions`, existant). Schéma appliqué par `prisma db push`, laissé à l'utilisateur.

### Routes et contrats (proposés)
- Routes de lecture/écriture de la mémoire (écriture réservée à l'appareil au clic ; lecture par le worker) ; nouveau `kind` `memory` dans les entrées de délégation (un runtime ancien l'ignore sans casser).
- `GET /llm-policy` avec les paliers `main` / `light` par fournisseur ; `maxSubagentsPerTurn` (0 = désactivé, défaut 8) dans la politique d'org.
- `contextRefs` étendu (20 par conversation, 5 par message) ; `read_resource` généralise `get_context_item` (qui reste lu comme alias) ; `search_in_resource` s'appuie sur `EncryptedSearchIndex`.
- Manifeste d'outils (L14) : `update_steps`, `spawn_subagent`, `read_resource`, `search_in_resource`, `propose_memory`, avec `regimes` (sous-agents absents hors régime `runtime` en v1).
- Prompt : source unique `src/ai/prompt/blocks.ts`, script `bun run ai:prompt` produisant `prompt-blocks.json` + empreinte SHA-256, **copié** dans l'app et le runtime ; suppression du code mort `getSystemPrompt`, `availableTools`, `getToolsSystemPrompt` de `src/utils/aiPrompt.ts` ; bloc de confidentialité réécrit (la phrase « 100% locales » disparaît).
- Catalogue RGPD (`src/privacy/catalog.ts`, thème `ai`) : `ai.memory` et `ai.memoryKeys` (`personal: 'direct'`, `e2ee`, base légale `contract` à valider, export chiffré + métadonnées). Purge quotidienne bornée à 1 an sans modification ; effacement au départ de l'org, à la suppression du compte et de l'org (cascade).
- Permissions : aucune permission d'org nouvelle annoncée par le plan ; la mémoire est strictement personnelle (jamais lue par un admin, jamais partagée entre orgs).

## 3. Invariants de sécurité (chacun aura son test, plan §8)

- Un enfant ne reçoit jamais `CK`, `MK`, ni une clé hors de ses `refs` ou de la délégation du parent ; ses outils ⊆ ceux du parent ∩ profil ; aucun outil mutant ni interactif.
- **Règle des deux** : un enfant n'a jamais à la fois des clés E2EE et l'accès web.
- Le superviseur refuse toute `signed_request` d'enfant hors liste fermée de routes en lecture ; profondeur 1 ; 3 enfants simultanés, 8 par tour ; tokens imputés au budget du parent.
- Résultat d'un sous-agent toujours enveloppé `untrusted` ; transcript de l'enfant non conservé.
- Aucun souvenir écrit sans action de l'appareil ; un worker ne peut pas écrire `AiMemoryEntry` ; une enveloppe `MK` copiée vers un autre utilisateur ou une autre org ne s'ouvre pas.
- Le mandataire refuse un `model` hors `main`/`light` autorisés (`proxy_model_forbidden`) ; palier toujours du **même fournisseur** que la conversation.
- Une ressource hors délégation n'est jamais lue ; droits revérifiés à chaque lecture ; MP et tickets de support jamais délégués.
- Le prompt n'est jamais servi à chaud par l'API (empreinte vérifiée dans l'app et le runtime).
- Aucune borne ne dépend du nombre de membres (orgs de 1 000 membres et plus).

## 4. Questions ouvertes pour la porte F (recommandation entre parenthèses)

- **D8-1** Que peut faire un sous-agent ? A lecture seule / B lecture + actions préparées / C mêmes droits que le parent (A).
- **D8-2** Sous-agents en mode local ? A non en v1 / B version simplifiée séquentielle (A).
- **D8-3** Mémoire entre conversations ? A aucune / B explicite, validée par clic / C automatique (B).
- **D8-4** Durée d'un souvenir ? A illimitée / B 1 an après la dernière modification, « Garder » / C 6 mois (B).
- **D8-5** Modèle léger ? A un seul modèle / B palier `light` choisi par l'admin, même fournisseur / C choix automatique (B).
- **D8-6** MP joints à une conversation de fond ? A refusé en runtime, possible en local / B permis après avertissement (A).

## 5. Découpage de L17 (résumé)

L17-spec, puis L17-prompt, L17-model, L17-mem-api (parallèles), puis L17-steps, L17-ctx, L17-res, L17-sub-rt, L17-sub-app, L17-mem-app, L17-mem-rt, L17-recette. Part `synco_api` : prompt (source), model, mem-api, manifeste, catalogue RGPD. Détail et dépendances : plan §10.

## 6. Points à surveiller

Descriptions d'outils servies par l'API (confiance déjà accordée au serveur, non étendue au prompt) ; capacité du runtime avec les enfants (réserve de moitié des places) ; recherche sémantique non promise en arrière-plan en v1 ; en régime `server`, les souvenirs injectés passent en clair par l'API (à écrire sur « Mes données ») ; `read_support_ticket` du catalogue L14 incohérent avec la non-délégation des clés de support (hors L16).
