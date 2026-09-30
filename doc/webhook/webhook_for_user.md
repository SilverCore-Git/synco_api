# 🔗 **Guide Utilisateur: Webhooks Synco**

> **Version:** 1.1.0  
> **Dernière mise à jour:** 27 Septembre 2026  
> **Public cible:** Utilisateurs Synco souhaitant recevoir des notifications de services externes

> ⚠️ **Le guide de référence côté produit est désormais le chapitre 8 du centre
> d'aide** (`synco_app/doc/08-webhooks.md`), seul document exposé aux
> utilisateurs et à Synco AI. Ce fichier-ci reste orienté API et lui est
> subordonné : en cas de divergence, c'est le chapitre 8 qui fait foi.

---

## 📖 **Sommaire**

1. [🎯 Introduction](#-introduction)
2. [⚙️ Prérequis](#-prérequis)
3. [🚀 Création d'un Webhook](#-création-dun-webhook)
4. [📝 Obtenir les informations d'authentification](#-obtenir-les-informations-dauthentification)
5. [📤 Envoyer un message à Synco](#-envoyer-un-message-à-synco)
   - [Message simple](#message-simple)
   - [Message avec embed (Discord-like)](#message-avec-embed-discord-like)
   - [Message GitHub](#message-github)
   - [Avec signature HMAC (recommandé)](#avec-signature-hmac-recommandé)
6. [🔄 Gestion des Webhooks](#-gestion-des-webhooks)
   - [Lister les webhooks](#lister-les-webhooks)
   - [Obtenir un webhook spécifique](#obtenir-un-webhook-spécifique)
   - [Mettre à jour un webhook](#mettre-à-jour-un-webhook)
   - [Régénérer le token](#régénérer-le-token)
   - [Supprimer un webhook](#supprimer-un-webhook)
   - [Voir les statistiques](#voir-les-statistiques)
7. [📊 Intégration avec des services populaires](#-intégration-avec-des-services-populaires)
   - [GitHub](#github)
   - [GitLab](#gitlab)
   - [Discord (via webhook forwarder)](#discord-via-webhook-forwarder)
   - [CI/CD (GitHub Actions, GitLab CI)](#cicd-github-actions-gitlab-ci)
   - [Zapier / Make.com](#zapier--makecom)
8. [⚠️ Limitations et quotas](#-limitations-et-quotas)
9. [🔍 Dépannage](#-dépannage)
10. [💡 Bonnes pratiques](#-bonnes-pratiques)

---

## 🎯 **Introduction**

Les **Webhooks Synco** vous permettent de recevoir des notifications et messages en temps réel depuis des services externes (GitHub, CI/CD, bots Discord, etc.) directement dans vos espaces de travail Synco.

### **À quoi ça sert ?**

✅ Recevoir des notifications GitHub (commits, issues, pull requests) dans Synco
✅ Intégrer votre bot Discord avec Synco
✅ Connecter votre pipeline CI/CD pour voir les builds en direct
✅ Créer des notifications personnalisées depuis n'importe quel service
✅ Automatiser l'envoi de messages vers votre équipe

### **Concept de base**

Un webhook est une **URL unique** que vous donnez à un service externe. Ce service enverra des données (appelées *payloads*) à cette URL, et Synco les transformera en messages lisibles dans votre espace.

**Schéma:**
```
Service Externe (GitHub, Discord, CI/CD)
        ↓ (POST avec payload JSON)
    https://api.synco.fr/api/webhooks/{id}/{token}
        ↓ (Authentification + Traitement)
    Votre Espace Synco
        ↓
    Messages visibles par votre équipe
```

---

## ⚙️ **Prérequis**

### **Compte et Espace Synco**
- ✅ Avoir un compte Synco valide
- ✅ Avoir accès à un **Workspace** (espace de travail)
- ✅ Être membre du Workspace (rôle: Member, Admin ou Owner)

### **Permissions nécessaires**
Pour créer et gérer des webhooks, vous devez avoir au moins le rôle **Member** dans le Workspace.

### **URL de base**
- API Synco: `https://api.synco.fr` (production)
- ou `https://192.168.1.73:9000` (développement local)

---

## 🚀 **Création d'un Webhook**

### **Via l'interface utilisateur**

1. Ouvrir **Paramètres de l'organisation → Webhooks** (tous les espaces) ou
   **Paramètres d'un espace → onglet Webhooks**
2. Cliquer sur **+**
3. Renseigner la photo de profil, le nom affiché et le salon de destination
4. Cliquer sur **Créer le webhook**
5. **Copier immédiatement** l'adresse d'envoi et le secret (ils ne seront plus affichés en clair)

Les permissions, la signature et le chiffrement se règlent ensuite dans la
fiche du webhook. Voir le chapitre 8 du centre d'aide pour le détail.

### **Via l'API (pour les utilisateurs avancés)**

```bash
curl -X POST \
  https://api.synco.fr/api/space/{spaceId}/webhooks \
  -H 'Authorization: Bearer YOUR_JWT_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Mon Webhook GitHub",
    "description": "Pour recevoir les notifications du dépôt MonProjet",
    "permissions": ["send_messages", "send_embeds", "send_attachments"]
  }'
```

**Réponse:**
```json
{
  "success": true,
  "webhook": {
    "id": "clxxxxx...",
    "name": "Mon Webhook GitHub",
    "token": "AbCdEfGhIjKlMnOpQrStUvWx",
    "secret": "VotreSecretSuperSecret123456...",
    "url": "https://api.synco.fr/api/webhooks/clxxxxx.../AbCdEfGhIjKlMnOpQrStUvWx",
    "e2eeEnabled": false,
    "createdAt": "2026-06-26T10:00:00.000Z"
  }
}
```

⚠️ **IMPORTANT**: 
- **Copiez immédiatement** le `secret` - il ne sera **jamais** affichée à nouveau
- **Conservez le secret en sécurité** - il permet de signer les requêtes
- **Ne partagez pas** l'URL du webhook publiquement

---

## 📝 **Obtenir les informations d'authentification**

### **URL du Webhook**
Format: `https://api.synco.fr/api/webhooks/{webhookId}/{token}`

Exemple: `https://api.synco.fr/api/webhooks/clabc123def456/AbCdEfGhIjKlMnOpQrStUvWx`

### **Secret HMAC**
Le secret est une chaîne de 36 caractères générée aléatoirement.
**Format:** `VotreSecretSuperSecret1234567890...`

### **Où stocker ces informations ?**
- **URL**: À fournir au service externe (GitHub, CI/CD, etc.)
- **Secret**: À conserver **secrètement** pour signer les requêtes (optionnel mais recommandé)

---

## 📤 **Envoyer un message à Synco**

### **Headers requis**

| Header | Obligatoire | Description |
|--------|-------------|-------------|
| `Content-Type` | ✅ Oui | Doit être `application/json` |
| `X-Synco-Signature` | ⚠️ Oui par défaut | Signature HMAC. Obligatoire tant que `requireSignature` est actif — c'est le cas de tout webhook créé depuis l'interface. |
| `X-Synco-Timestamp` | ⚠️ Oui par défaut | Timestamp en millisecondes, anti-rejeu (fenêtre de 5 minutes). |

---

### **1. Message simple**

**Payload minimal:**
```json
{
  "content": "Bonjour depuis mon webhook ! 👋"
}
```

**Requête cURL:**
```bash
curl -X POST \
  https://api.synco.fr/api/webhooks/{webhookId}/{token} \
  -H 'Content-Type: application/json' \
  -d '{"content": "Bonjour depuis mon webhook ! 👋"}'
```

**Résultat dans Synco:**
> Un message simple "Bonjour depuis mon webhook ! 👋" apparaîtra dans votre espace.

---

### **2. Message avec embed (Discord-like)**

**Payload avec embed:**
```json
{
  "content": "Nouvelle notification !",
  "username": "Mon Bot",
  "avatar_url": "https://mon-avatar.com/bot.png",
  "embeds": [
    {
      "title": "✅ Build réussie !",
      "description": "Le build #1234 a réussi sur la branche main",
      "color": "#28a745",
      "fields": [
        {"name": "Branch", "value": "main", "inline": true},
        {"name": "Commit", "value": "abc123...", "inline": true},
        {"name": "Duration", "value": "2m 34s", "inline": true}
      ],
      "timestamp": "2026-06-26T10:30:00.000Z",
      "footer": {
        "text": "GitHub Actions",
        "icon_url": "https://github.com/favicon.ico"
      }
    }
  ]
}
```

**Résultat dans Synco:**
> Un message avec un embed riche sera affiché, similaire à ce que vous voyez sur Discord.

---

### **3. Message GitHub**

Synco **détecte automatiquement** les payloads GitHub et les convertit en embeds lisibles.

**Exemple de payload GitHub (Push Event):**
```json
{
  "action": "push",
  "repository": {
    "name": "MonProjet",
    "full_name": "mon-org/MonProjet",
    "html_url": "https://github.com/mon-org/MonProjet"
  },
  "push": {
    "ref": "refs/heads/main",
    "commits": [
      {
        "id": "abc123...",
        "message": "Fix bug in login page",
        "author": {"name": "John Doe"}
      }
    ]
  },
  "sender": {
    "login": "john-doe",
    "avatar_url": "https://avatars.githubusercontent.com/u/1234567"
  }
}
```

**Résultat dans Synco:**
> Un embed GitHub formaté sera automatiquement généré avec:
> - Titre: "📤 Push Event"
> - Description: "3 commit(s) pushed to `main` in mon-org/MonProjet"
> - Champs: Liste des commits
> - Auteur: john-doe avec avatar

---

### **4. Avec signature HMAC (recommandé)**

La signature HMAC est **exigée par défaut** : un webhook créé depuis
l'interface refuse en 401 toute requête non signée. Elle ne peut être
désactivée que depuis ses réglages avancés.

**Étape 1: Générer la signature**

```bash
# Linux/macOS
TIMESTAMP=$(date +%s%3N)  # Timestamp en millisecondes
BODY='{"content":"Test message"}'
SIGNATURE=$(echo -n "${TIMESTAMP}${BODY}" | openssl dgst -sha256 -hmac "VOTRE_SECRET" | cut -d' ' -f2)

echo "Timestamp: ${TIMESTAMP}"
echo "Signature: ${SIGNATURE}"
```

**Étape 2: Envoyer la requête**

```bash
curl -X POST \
  https://api.synco.fr/api/webhooks/{webhookId}/{token} \
  -H 'Content-Type: application/json' \
  -H "X-Synco-Timestamp: ${TIMESTAMP}" \
  -H "X-Synco-Signature: t=${TIMESTAMP},v1=${SIGNATURE}" \
  -d "${BODY}"
```

**Format de la signature:** `t=<timestamp>,v1=<hmac_sha256_hex>`

---

## 🔄 **Gestion des Webhooks**

### **Lister les webhooks d'un Workspace**

**Requête:**
```bash
curl -X GET \
  https://api.synco.fr/api/space/{spaceId}/webhooks \
  -H 'Authorization: Bearer YOUR_JWT_TOKEN'
```

**Réponse:**
```json
{
  "success": true,
  "webhooks": [
    {
      "id": "clxxxxx...",
      "name": "Mon Webhook GitHub",
      "description": "Pour GitHub",
      "url": "https://api.synco.fr/api/webhooks/clxxxxx.../AbCdEfGhIj...",
      "secret": "***",  // Toujours masqué
      "isActive": true,
      "e2eeEnabled": false,
      "usageCount": 42,
      "lastUsedAt": "2026-06-26T10:30:00.000Z"
    }
  ]
}
```

---

### **Obtenir un webhook spécifique**

**Requête:**
```bash
curl -X GET \
  https://api.synco.fr/api/webhooks/{webhookId} \
  -H 'Authorization: Bearer YOUR_JWT_TOKEN'
```

**Réponse:** Identique à la création, mais le `secret` est masqué (`"***"`).

---

### **Mettre à jour un webhook**

**Requête:**
```bash
curl -X PUT \
  https://api.synco.fr/api/webhooks/{webhookId} \
  -H 'Authorization: Bearer YOUR_JWT_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Nouveau nom",
    "description": "Nouvelle description",
    "isActive": false,
    "permissions": ["send_messages"]
  }'
```

**Permissions disponibles:**
- `send_messages` - Envoyer des messages textuels
- `send_embeds` - Envoyer des embeds
- `send_attachments` - Envoyer des pièces jointes
- `manage_webhook` - Modifier le webhook
- `view_stats` - Voir les statistiques

---

### **Régénérer le token**

⚠️ **Attention**: La régénération du token **invalide l'ancien token**. Tous les services utilisant l'ancien token devront être mis à jour.

**Requête:**
```bash
curl -X POST \
  https://api.synco.fr/api/webhooks/{webhookId}/regenerate \
  -H 'Authorization: Bearer YOUR_JWT_TOKEN'
```

**Réponse:**
```json
{
  "success": true,
  "webhook": {
    "id": "clxxxxx...",
    "token": "NOUVEAU_TOKEN",
    "secret": "NOUVEAU_SECRET",
    "url": "https://api.synco.fr/api/webhooks/clxxxxx.../NOUVEAU_TOKEN"
  }
}
```

⚠️ **Conservez le nouveau token et secret immédiatement !**

---

### **Supprimer un webhook**

**Requête:**
```bash
curl -X DELETE \
  https://api.synco.fr/api/webhooks/{webhookId} \
  -H 'Authorization: Bearer YOUR_JWT_TOKEN'
```

**Réponse:**
```json
{
  "success": true,
  "message": "Webhook deleted successfully"
}
```

⚠️ **Cette action est irréversible !**

---

### **Voir les statistiques**

**Requête:**
```bash
curl -X GET \
  https://api.synco.fr/api/webhooks/{webhookId}/stats \
  -H 'Authorization: Bearer YOUR_JWT_TOKEN'
```

**Réponse:**
```json
{
  "success": true,
  "stats": {
    "totalCalls": 42,
    "successCount": 40,
    "errorCount": 2,
    "lastUsedAt": "2026-06-26T10:30:00.000Z",
    "lastErrorAt": "2026-06-25T08:15:00.000Z",
    "createdAt": "2026-06-20T14:00:00.000Z"
  }
}
```

---

## 📊 **Intégration avec des services populaires**

### **GitHub**

1. **Dans GitHub:**
   - Allez dans **Settings** → **Webhooks** → **Add webhook**
   
2. **Configurer:**
   - **Payload URL**: `https://api.synco.fr/api/webhooks/{webhookId}/{token}`
   - **Content Type**: `application/json`
   - **Secret**: (facultatif) Votre secret pour la vérification HMAC
   - **Events**: Sélectionnez les événements souhaités
   
3. **Tester:**
   - Cliquez sur **Send test payload**
   - Un message devrait apparaître dans votre espace Synco

**Événements supportés:**
- ✅ Push
- ✅ Issues (opened, closed, reopened, etc.)
- ✅ Pull Requests (opened, closed, merged, etc.)
- ✅ Releases
- ✅ Et tous les autres événements GitHub

---

### **GitLab**

1. **Dans GitLab:**
   - Allez dans **Settings** → **Webhooks**
   
2. **Configurer:**
   - **URL**: `https://api.synco.fr/api/webhooks/{webhookId}/{token}`
   - **Secret Token**: (facultatif) Votre secret
   - **Trigger**: Sélectionnez les événements

---

### **Discord (via webhook forwarder)**

Comme Discord ne permet pas de configurer des webhooks sortants personnalisés, vous devez utiliser un **service de forwarding** comme:

- **Zapier** (zapier.com)
- **Make.com** (make.com)
- **Pipedream** (pipedream.com)

**Configuration typique:**
1. Créer un webhook Discord dans votre serveur
2. Configurer un bot (Zapier/Make) pour:
   - Recevoir les messages de Discord
   - Les forwarder à votre URL Synco

---

### **CI/CD (GitHub Actions, GitLab CI)**

#### **GitHub Actions**

```yaml
# .github/workflows/notify-synco.yml
name: Notify Synco on Push

on: [push]

jobs:
  notify:
    runs-on: ubuntu-latest
    steps:
      - name: Send notification to Synco
        run: |
          curl -X POST \
            https://api.synco.fr/api/webhooks/${{ secrets.SYNCO_WEBHOOK_ID }}/${{ secrets.SYNCO_WEBHOOK_TOKEN }} \
            -H 'Content-Type: application/json' \
            -d '{
              "content": "Build déclenché sur ${GITHUB_REPOSITORY}",
              "embeds": [{
                "title": "🚀 GitHub Actions",
                "description": "Workflow: ${GITHUB_WORKFLOW}\nBranch: ${GITHUB_REF_NAME}\nCommit: ${GITHUB_SHA}",
                "color": "#007acc"
              }]
            }'
```

**Variables d'environnement nécessaires:**
- `SYNCO_WEBHOOK_ID` - L'ID du webhook
- `SYNCO_WEBHOOK_TOKEN` - Le token du webhook

#### **GitLab CI**

```yaml
# .gitlab-ci.yml
notify_synco:
  stage: deploy
  script:
    - |
      curl -X POST \
        https://api.synco.fr/api/webhooks/$SYNCO_WEBHOOK_ID/$SYNCO_WEBHOOK_TOKEN \
        -H 'Content-Type: application/json' \
        -d '{
          "content": "Pipeline terminée",
          "embeds": [{
            "title": "✅ GitLab CI",
            "description": "Pipeline #$CI_PIPELINE_ID terminée sur $CI_COMMIT_REF_NAME",
            "color": "$([ $CI_JOB_STATUS == "success" ] && echo "#28a745" || echo "#dc3545")",
            "fields": [
              {"name": "Status", "value": "$CI_JOB_STATUS", "inline": true},
              {"name": "Duration", "value": "$CI_JOB_DURATION", "inline": true}
            ]
          }]
        }'
  only:
    - main
    - merge_requests
```

---

### **Zapier / Make.com**

1. **Créer un nouveau scénario**
2. **Déclencheur (Trigger):**
   - Sélectionnez votre service (GitHub, Discord, etc.)
   - Choisissez l'événement (ex: New Commit, New Message)
3. **Action:**
   - Sélectionnez **Webhooks** → **Custom Request**
   - **Method**: POST
   - **URL**: `https://api.synco.fr/api/webhooks/{webhookId}/{token}`
   - **Data**: Mappez les champs de votre service vers le format Synco
   - **Headers**: `Content-Type: application/json`

---

## ⚠️ **Limitations et quotas**

### **Rate Limiting**

| Limite | Valeur | Période |
|--------|--------|---------|
| Par webhook | 100 requêtes | Minute |
| Par IP | 1000 requêtes | Minute |
| Taille max payload | 1 Mo | Par requête |

### **Quotas**

- **Nombre de webhooks par Workspace**: Illimité (sous réserve de limites système)
- **Nombre de messages par mois**: Illimité (sous réserve des limites de stockage)
- **Conservation des messages**: Selon la configuration de votre instance

### **Restrictions**

- ❌ Les webhooks **inactifs** ne reçoivent pas de messages
- ❌ Les tokens **régénérés** invalident l'ancien token
- ❌ Les requêtes **sans token valide** sont rejetées avec HTTP 401
- ❌ Les requêtes **trop fréquentes** sont rejetées avec HTTP 429
- ❌ Les payloads **trop grands** (>1MB) sont rejetés avec HTTP 413

---

## 🔍 **Dépannage**

### **Problème: "Invalid token" (HTTP 401)**

**Causes possibles:**
- Token incorrect dans l'URL
- Webhook désactivé
- Webhook supprimé

**Solution:**
- Vérifiez que l'URL est correcte: `https://api.synco.fr/api/webhooks/{webhookId}/{token}`
- Vérifiez que le webhook est actif (via l'API ou l'UI)
- Régénérez le token si nécessaire

---

### **Problème: "Too many requests" (HTTP 429)**

**Causes possibles:**
- Plus de 100 requêtes/minute pour ce webhook
- Plus de 1000 requêtes/minute depuis votre IP

**Solution:**
- Attendez 1 minute et réessayez
- Réduisez la fréquence de vos requêtes
- Si vous avez besoin de plus de requêtes, contactez l'administrateur

---

### **Problème: "Webhook not found" (HTTP 404)**

**Causes possibles:**
- Webhook ID incorrect
- Workspace ID incorrect
- Le webhook a été supprimé

**Solution:**
- Vérifiez l'ID du webhook
- Vérifiez que vous utilisez le bon Workspace
- Listez les webhooks pour confirmer l'ID

---

### **Problème: Les messages n'apparaissent pas dans Synco**

**Causes possibles:**
- Le webhook pointe vers le mauvais Workspace
- Aucun thread dans le Workspace (les messages sont envoyés dans le premier thread)
- Problème de permissions

**Solution:**
- Vérifiez que le Workspace a au moins un thread
- Vérifiez les logs d'audit du webhook (`/api/webhooks/{id}/stats`)
- Activez le mode debug si nécessaire

---

### **Problème: "Invalid signature" (HTTP 401)**

**Causes possibles:**
- Secret incorrect
- Signature mal générée
- Timestamp trop ancien (> 5 minutes)

**Solution:**
- Vérifiez que vous utilisez le bon secret
- Vérifiez la génération de la signature:
  ```bash
  SIGNATURE=$(echo -n "${TIMESTAMP}${BODY}" | openssl dgst -sha256 -hmac "SECRET" | cut -d' ' -f2)
  ```
- Vérifiez que le timestamp est récent

---

## 💡 **Bonnes pratiques**

### **1. Sécurité**

✅ **Toujours utiliser la signature HMAC** pour une sécurité optimale
✅ **Ne jamais partager** votre secret
✅ **Conserver le secret en sécurité** (variable d'environnement, coffre-fort)
✅ **Utiliser HTTPS** pour toutes les requêtes
✅ **Valider les réponses** (HTTP 200 = succès)

❌ **Ne pas** inclure le secret dans l'URL
❌ **Ne pas** stocker le secret dans le code source
❌ **Ne pas** utiliser de token/secret faibles

---

### **2. Performance**

✅ **Grouper les notifications** si possible (ex: 1 message pour 10 commits)
✅ **Utiliser des embeds** pour une meilleure lisibilité
✅ **Limiter la fréquence** pour éviter le rate limiting
✅ **Utiliser le champ `_synco.targetThreadId`** pour cibler un thread spécifique

---

### **3. Organisation**

✅ **Donner des noms clairs** à vos webhooks (ex: "GitHub - MonProjet")
✅ **Ajouter une description** pour expliquer l'usage
✅ **Désactiver les webhooks inutilisés**
✅ **Supprimer les webhooks obsolètes**

---

### **4. Monitoring**

✅ **Vérifier régulièrement les statistiques** (`/api/webhooks/{id}/stats`)
✅ **Surveiller les erreurs** pour identifier les problèmes
✅ **Tester après création** avec un message simple
✅ **Documenter l'usage** de chaque webhook

---


## 🆘 **Support**

Pour toute question ou problème:
- Consultez la **[FAQ](#-dépannage)** ci-dessus
- Vérifiez les **logs d'audit** de votre webhook
- Contactez l'**administrateur Synco** de votre organisation

---

*Documentation générée par Mistral Vibe pour Synco - 26 Juin 2026*
