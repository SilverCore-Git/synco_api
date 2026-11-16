# 🔗 **Documentation Développeur: Webhooks Synco**

> **Version:** 1.0.0  
> **Dernière mise à jour:** 26 Juin 2026  
> **Public cible:** Développeurs intégrant des services externes avec Synco via webhooks

---

## 📖 **Sommaire**

1. [🎯 Introduction Technique](#-introduction-technique)
2. [🏗️ Architecture des Webhooks](#-architecture-des-webhooks)
3. [📦 Structure des Payloads JSON](#-structure-des-payloads-json)
4. [📤 Envoyer des Messages à Synco](#-envoyer-des-messages-à-synco)
5. [🔐 Authentification](#-authentification)
6. [🔄 Chiffrement E2EE (Optionnel)](#-chiffrement-e2ee-optionnel)
7. [📊 Intégration Complète](#-intégration-complète)
8. [⚡ Exemples de Code](#-exemples-de-code)
9. [📚 Référence API Complète](#-référence-api-complète)
10. [🧪 Test et Dépannage](#-test-et-dépannage)
11. [💡 Bonnes Pratiques pour Développeurs](#-bonnes-pratiques-pour-développeurs)

---

## 🎯 **Introduction Technique**

Les **Webhooks Synco** fournissent une API REST simple pour envoyer des messages et notifications depuis des services externes vers les espaces de travail Synco.

### **Cas d'utilisation typiques**

- Intégration de bots et services externes
- Réception de notifications GitHub/GitLab
- Forwarding de messages Discord
- Notifications CI/CD (GitHub Actions, GitLab CI, Jenkins)
- Création de connecteurs personnalisés

### **Caractéristiques Techniques**

| Caractéristique | Valeur |
|----------------|--------|
| **URL de base** | `https://api.synco.fr/api/webhooks/` |
| **Format** | JSON (Content-Type: application/json) |
| **Méthode HTTP** | POST uniquement |
| **Authentification** | Token URL + HMAC-SHA256 (obligatoire par défaut, cf. `requireSignature`) |
| **Taille max payload** | 1 Mo |
| **Rate limiting** | 100/min/webhook, 1000/min/IP |
| **Timeout** | 30 secondes |

---

## 🏗️ **Architecture des Webhooks**

```
┌─────────────────────────────────────────────────────────────────┐
│                        VOTRE SERVICE                                │
└───────────────────────────┬─────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────┐
│                   ENDPOINT WEBHOOK SYNCO                           │
│  POST /api/webhooks/{webhookId}/{token}                            │
│                                                                     │
│  ┌─────────────────────────────────────────────────────────────┐│
│  │  1. Vérification Token URL                                   ││
│  │  2. Vérification HMAC (si headers)                           ││
│  │  3. Validation anti-replay (timestamp)                      ││
│  │  4. Validation du payload (Zod schema)                      ││
│  │  5. Déchiffrement E2EE (si activé)                           ││
│  │  6. Détection du format (Discord/GitHub/Synco)               ││
│  │  7. Mapping vers le format interne Synco                   ││
│  │  8. Envoi dans le thread cible                              ││
│  │  9. Logging (audit + messages)                              ││
│  └─────────────────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────┐
│                      ESPACE SYNCO                                  │
│  Workspace → Thread → Messages (avec embeds, attachments)         │
└─────────────────────────────────────────────────────────────────┘
```

---

## 📦 **Structure des Payloads JSON**

Synco accepte plusieurs formats de payloads et les convertit automatiquement en messages adaptés à l'interface.

---

### **1. Format Synco Natif (Recommandé)**

Le format le plus simple et le plus flexible.

#### **Schema JSON**

```typescript
interface SyncoWebhookPayload {
  // Contenu principal (obligatoire ou embeds requis)
  content?: string;           // Max: 4096 caractères
  
  // Auteur du message (optionnel)
  username?: string;          // Max: 100 caractères
  avatar_url?: string;       // URL valide (http/https)
  
  // Embeds riches (optionnel)
  embeds?: Embed[];          // Max: 10 embeds
  
  // Pièces jointes (optionnel)
  attachments?: Attachment[];
  
  // Mentions (optionnel)
  mentions?: string[];       // Max: 50 mentions
  
  // Options Synco spécifiques
  _synco?: {
    targetThreadId?: string;  // ID du thread cible (sinon = premier thread)
    encrypted?: boolean;      // Indicateur de chiffrement
    mappings?: Record<string, string>;  // Mappings personnalisés
  };
}

interface Embed {
  title?: string;            // Max: 256 caractères
  description?: string;      // Max: 4096 caractères
  url?: string;              // URL valide
  color?: string;            // Format: #RRGGBB (hex)
  timestamp?: string;        // Format: ISO 8601
  
  author?: {
    name?: string;          // Max: 256 caractères
    icon_url?: string;      // URL valide
  };
  
  footer?: {
    text?: string;          // Max: 2048 caractères
    icon_url?: string;      // URL valide
  };
  
  fields?: EmbedField[];     // Max: 25 fields
  image?: { url?: string };
  thumbnail?: { url?: string };
}

interface EmbedField {
  name: string;              // Max: 256 caractères
  value: string;             // Max: 1024 caractères
  inline?: boolean;         // Default: false
}

interface Attachment {
  url: string;              // URL valide (obligatoire)
  filename?: string;        // Max: 256 caractères
  size?: number;            // Taille en octets
}
```

#### **Exemple Complet**

```json
{
  "content": "Nouvelle alerte de monitoring !",
  "username": "MonitorBot",
  "avatar_url": "https://example.com/bot-avatar.png",
  "embeds": [
    {
      "title": "⚠️ CPU Usage High",
      "description": "Server load is at 95% for the last 5 minutes",
      "color": "#dc3545",
      "timestamp": "2026-06-26T14:30:00.000Z",
      "author": {
        "name": "Monitoring System",
        "icon_url": "https://example.com/monitoring-icon.png"
      },
      "footer": {
        "text": "Alert #12345",
        "icon_url": "https://example.com/alert-icon.png"
      },
      "fields": [
        {"name": "Server", "value": "production-01", "inline": true},
        {"name": "CPU Usage", "value": "95%", "inline": true},
        {"name": "Memory", "value": "85%", "inline": true},
        {"name": "Duration", "value": "5m 12s", "inline": false}
      ],
      "image": {
        "url": "https://example.com/graphs/cpu-usage.png"
      }
    }
  ],
  "attachments": [
    {
      "url": "https://example.com/logs/error.log",
      "filename": "error.log",
      "size": 10240
    }
  ],
  "_synco": {
    "targetThreadId": "cl1234567890abcdef"
  }
}
```

---

### **2. Format Discord**

Synco détecte automatiquement les payloads Discord et les convertit.

> ⚠️ **Couleur des embeds :** Discord exprime `color` en entier (`3447003`),
> mais la validation du payload passe **avant** la conversion Discord et
> n'accepte qu'une chaîne `#RRGGBB`. Un entier est refusé en
> `400 Validation error` (`embeds.0.color : expected string, received number`).
> Envoyez donc la couleur en hexadécimal, même au format Discord :
> `3447003` → `"#3498db"`.

#### **Schema Discord**

```typescript
interface DiscordWebhookPayload {
  content?: string;           // Message textuel
  username?: string;          // Nom de l'auteur
  avatar_url?: string;       // Avatar de l'auteur
  tts?: boolean;              // Text-to-speech (ignoré)
  embeds?: any[];             // Embeds Discord (convertis)
  attachments?: any[];        // Pièces jointes
  components?: any[];         // Boutons (non supportés pour l'instant)
  allowed_mentions?: any;     // Mentions autorisées
}
```

#### **Exemple Discord**

```json
{
  "content": "Nouveau commit sur la branche main",
  "username": "GitHub Bot",
  "avatar_url": "https://github.com/favicon.ico",
  "embeds": [
    {
      "title": " Commit: abc1234",
      "description": "Fix login page bug",
      "color": "#3498db",
      "author": {
        "name": "John Doe",
        "icon_url": "https://avatars.githubusercontent.com/u/1234567"
      },
      "fields": [
        {"name": "Repository", "value": "mon-org/mon-projet", "inline": true},
        {"name": "Branch", "value": "main", "inline": true}
      ]
    }
  ]
}
```

---

### **3. Format GitHub**

Synco détecte et convertit automatiquement les webhooks GitHub.

#### **Événements Supportés**

| Événement | Action | Description |
|-----------|--------|-------------|
| `push` | - | Push de commits |
| `issues` | opened/closed/reopened | Ouverture/fermeture d'issue |
| `pull_request` | opened/closed/merged | PR créées/fermées/mergeées |
| `release` | published | Nouvelle release |
| `create` | - | Création de branche/tag |
| `delete` | - | Suppression de branche/tag |

#### **Exemple GitHub (Push)**

```json
{
  "action": "push",
  "repository": {
    "id": 123456789,
    "name": "mon-projet",
    "full_name": "mon-org/mon-projet",
    "private": false,
    "html_url": "https://github.com/mon-org/mon-projet",
    "description": "Un super projet",
    "owner": {
      "login": "mon-org",
      "avatar_url": "https://avatars.githubusercontent.com/u/1234567"
    }
  },
  "pusher": {
    "name": "john-doe",
    "email": "john@example.com"
  },
  "ref": "refs/heads/main",
  "before": "abc123",
  "after": "def456",
  "created": false,
  "deleted": false,
  "forced": false,
  "base_ref": null,
  "compare": "https://github.com/mon-org/mon-projet/compare/abc123...def456",
  "commits": [
    {
      "id": "def456",
      "message": "Fix login page bug",
      "timestamp": "2026-06-26T14:30:00Z",
      "author": {
        "name": "John Doe",
        "email": "john@example.com",
        "username": "john-doe"
      },
      "committer": {
        "name": "GitHub",
        "email": "noreply@github.com",
        "username": "web-flow"
      },
      "added": ["src/login.js"],
      "removed": [],
      "modified": ["src/App.js"]
    }
  ],
  "head_commit": {
    "id": "def456",
    "message": "Fix login page bug",
    "timestamp": "2026-06-26T14:30:00Z",
    "author": {"name": "John Doe", "email": "john@example.com"},
    "committer": {"name": "GitHub", "email": "noreply@github.com"},
    "url": "https://github.com/mon-org/mon-projet/commit/def456"
  }
}
```

**Résultat:** Un embed formaté sera généré automatiquement avec les informations du commit.

---

### **4. Format Générique**

Pour tout autre format, Syncoera essayer de mapper automatiquement les champs.

```json
{
  "message": "Mon message",
  "title": "Mon titre",
  "author": "Mon auteur",
  "url": "https://example.com"
}
```

**Mapping automatique:**
- `message` → `content`
- `title` → embed.title
- `author` → embed.author.name
- `url` → embed.url

---

## 📤 **Envoyer des Messages à Synco**

### **URL du Webhook**

```
https://api.synco.fr/api/webhooks/{webhookId}/{token}
```

**Exemple:** `https://api.synco.fr/api/webhooks/clabc123def456/AbCdEfGhIjKlMnOpQrStUvWx`

---

### **Méthode HTTP**

**Seul POST est accepté** - Toutes les autres méthodes retourneront HTTP 405.

---

### **Headers Requins**

| Header | Obligatoire | Description | Exemple |
|--------|-------------|-------------|---------|
| `Content-Type` | ✅ Oui | Doit être `application/json` | `application/json` |
| `X-Synco-Signature` | ❌ Non | Signature HMAC-SHA256 | `t=1234567890,v1=abc123...` |
| `X-Synco-Timestamp` | ❌ Non | Timestamp pour anti-replay | `1656234567890` |

---

### **Réponse HTTP**

| Code | Description | Body |
|------|-------------|------|
| `200` | Succès | `{"success": true, "messageId": "...", "threadId": "...", "receivedAt": "..."}` |
| `400` | Payload invalide | `{"success": false, "error": "Validation error", "details": [...]}` |
| `401` | Authentification échouée | `{"success": false, "error": "Unauthorized", "message": "..."}` |
| `403` | Accès refusé | `{"success": false, "error": "Forbidden", "message": "..."}` |
| `404` | Webhook non trouvé | `{"success": false, "error": "Not found", "message": "..."}` |
| `413` | Payload trop grand | `{"success": false, "error": "Payload too large"}` |
| `429` | Rate limited | `{"success": false, "error": "Rate limited", "retryAfter": 60}` |
| `500` | Erreur serveur | `{"success": false, "error": "Internal Server Error"}` |

---

## 🔐 **Authentification**

Synco propose **3 niveaux de sécurité** pour les webhooks.

---

### **Niveau 1: Token URL (Obligatoire)**

Chaque webhook a une URL unique contenant un **token secret** :

```
https://api.synco.fr/api/webhooks/{webhookId}/{token}
```

- **webhookId**: Identifiant unique du webhook (ex: `clabc123def456`)
- **token**: Token secret de 24 caractères (base62)

**Génération:** Le token est généré aléatoirement lors de la création du webhook.

---

### **Niveau 2: Signature HMAC-SHA256 (Recommandé)**

Pour une sécurité accrue, vous pouvez signer vos requêtes avec le **secret** du webhook.

#### **Génération de la Signature**

```bash
# Linux/macOS
TIMESTAMP=$(date +%s%3N)  # Timestamp en millisecondes
BODY='{"content":"Hello World"}'

# Générer la signature HMAC-SHA256
SIGNATURE=$(echo -n "${TIMESTAMP}${BODY}" | \
  openssl dgst -sha256 -hmac "VOTRE_SECRET" | \
  cut -d' ' -f2)

# Résultat: t=<timestamp>,v1=<signature_hex>
SIGNATURE_HEADER="t=${TIMESTAMP},v1=${SIGNATURE}"
```

#### **Algorithme**

```
HMAC-SHA256(
  input: timestamp + body,
  key: webhook_secret
) → hex_string

Format final: "t={timestamp},v1={hex_string}"
```

#### **Valeurs d'exemple**

```
Timestamp: 1656234567890
Body: {"content":"Hello World"}
Secret: MonSuperSecret1234567890

Concatenated: 1656234567890{"content":"Hello World"}
HMAC-SHA256: 5f4dcc3b5aa765d61d8327deb882cf99...
Signature: t=1656234567890,v1=5f4dcc3b5aa765d61d8327deb882cf99...
```

#### **Requête avec Signature**

```bash
curl -X POST \
  https://api.synco.fr/api/webhooks/{webhookId}/{token} \
  -H 'Content-Type: application/json' \
  -H "X-Synco-Timestamp: ${TIMESTAMP}" \
  -H "X-Synco-Signature: t=${TIMESTAMP},v1=${SIGNATURE}" \
  -d "${BODY}"
```

#### **Protection Anti-Replay**

- Le timestamp doit être **inférieur à 5 minutes** (300000 ms)
- Les timestamps trop anciens sont rejetés avec HTTP 401

---

### **Niveau 3: Chiffrement E2EE (Optionnel)**

Le chiffrement de bout en bout est disponible pour les messages sensibles.

#### **Activation**

Lors de la création du webhook, définissez `e2eeEnabled: true`:

```json
{
  "name": "Mon Webhook Sécurisé",
  "e2eeEnabled": true
}
```

**Réponse:**
```json
{
  "publicKey": "Base64EncodedPublicKey...",
  "privateKey": null,  // La clé privée est stockée chiffrée côté serveur
  "keyIv": "Base64EncodedIV..."
}
```

#### **Chiffrement d'un Message**

**Algorithme:** AES-256-GCM

**Champs requis:**
- `content`: Le contenu chiffré (base64)
- `encrypted`: `true`
- `nonce`: IV utilisé pour le chiffrement (base64)
- `tag`: Tag d'authentification (base64, optionnel selon l'implémentation)

**Exemple de payload chiffré:**

```json
{
  "content": "Base64EncodedCiphertext...",
  "encrypted": true,
  "nonce": "Base64EncodedIV...",
  "_synco": {
    "encrypted": true
  }
}
```

**Note:** Le déchiffrement est effectué côté serveur avec la clé privée du webhook.

---

## 📊 **Intégration Complète**

### **Étapes pour Intégrer un Service**

1. **Créer un webhook Synco** (via API ou UI future)
2. **Copier l'URL et le secret**
3. **Configurer votre service** avec l'URL du webhook
4. **Envoyer un message de test** pour vérifier la connexion
5. **Implémenter la signature HMAC** (recommandé)
6. **Gérer les erreurs** (rate limiting, token invalide, etc.)

---

### **Diagramme de Séquence**

```mermaid
graph TD
    A[Votre Service] -->|POST /webhooks/{id}/{token}| B[Synco API]
    B --> C{Vérification Token URL}
    C -->|✅ Valide| D[Vérification HMAC]
    C -->|❌ Invalide| E[401 Unauthorized]
    D -->|✅ Valide| F[Validation Payload]
    D -->|❌ Invalide| E
    F -->|✅ Valide| G[Détection Format]
    F -->|❌ Invalide| E
    G --> H[Mapping → Synco Format]
    H --> I[Envoi dans Thread]
    I --> J[200 OK]
```

---

## ⚡ **Exemples de Code**

---

### **JavaScript / Node.js**

```javascript
const crypto = require('crypto');
const fetch = require('node-fetch');

// Configuration
const WEBHOOK_URL = 'https://api.synco.fr/api/webhooks/{webhookId}/{token}';
const WEBHOOK_SECRET = 'VotreSecretSuperSecret1234567890';

// Générer une signature HMAC
function generateSignature(timestamp, body, secret) {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(timestamp + body);
  return `t=${timestamp},v1=${hmac.digest('hex')}`;
}

// Envoyer un message simple
async function sendSimpleMessage(content) {
  const body = JSON.stringify({ content });
  const timestamp = Date.now().toString();
  const signature = generateSignature(timestamp, body, WEBHOOK_SECRET);
  
  const response = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Synco-Timestamp': timestamp,
      'X-Synco-Signature': signature
    },
    body
  });
  
  return response.json();
}

// Envoyer un message avec embed
async function sendEmbedMessage() {
  const payload = {
    content: 'Nouvelle notification !',
    username: 'Mon Bot',
    embeds: [{
      title: '✅ Succès !',
      description: 'Votre opération a réussi',
      color: '#28a745',
      fields: [
        { name: 'Status', value: 'OK', inline: true },
        { name: 'Temps', value: '1.2s', inline: true }
      ]
    }]
  };
  
  const body = JSON.stringify(payload);
  const timestamp = Date.now().toString();
  const signature = generateSignature(timestamp, body, WEBHOOK_SECRET);
  
  const response = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Synco-Timestamp': timestamp,
      'X-Synco-Signature': signature
    },
    body
  });
  
  return response.json();
}

// Utilisation
sendSimpleMessage('Bonjour depuis Node.js!')
  .then(console.log)
  .catch(console.error);
```

---

### **Python**

```python
import requests
import hashlib
import hmac
import time
import json

# Configuration
WEBHOOK_URL = 'https://api.synco.fr/api/webhooks/{webhookId}/{token}'
WEBHOOK_SECRET = 'VotreSecretSuperSecret1234567890'

# Générer une signature HMAC
def generate_signature(timestamp, body, secret):
    message = f"{timestamp}{body}".encode('utf-8')
    signature = hmac.new(
        secret.encode('utf-8'),
        message,
        hashlib.sha256
    ).hexdigest()
    return f"t={timestamp},v1={signature}"

# Envoyer un message
def send_message(content, embeds=None, username=None):
    payload = {
        'content': content
    }
    
    if embeds:
        payload['embeds'] = embeds
    if username:
        payload['username'] = username
    
    body = json.dumps(payload)
    timestamp = str(int(time.time() * 1000))
    signature = generate_signature(timestamp, body, WEBHOOK_SECRET)
    
    headers = {
        'Content-Type': 'application/json',
        'X-Synco-Timestamp': timestamp,
        'X-Synco-Signature': signature
    }
    
    response = requests.post(WEBHOOK_URL, headers=headers, data=body)
    return response.json()

# Utilisation
result = send_message(
    'Bonjour depuis Python !',
    username='MonBot',
    embeds=[{
        'title': '✅ Test réussi',
        'description': 'Connexion réussie',
        'color': '#28a745'
    }]
)
print(result)
```

---

### **PHP**

```php
<?php

// Configuration
$webhookUrl = 'https://api.synco.fr/api/webhooks/{webhookId}/{token}';
$webhookSecret = 'VotreSecretSuperSecret1234567890';

// Générer une signature HMAC
function generateSignature($timestamp, $body, $secret) {
    $message = $timestamp . $body;
    $signature = hash_hmac('sha256', $message, $secret);
    return 't=' . $timestamp . ',v1=' . $signature;
}

// Envoyer un message
function sendMessage($content, $embeds = null, $username = null) {
    global $webhookUrl, $webhookSecret;
    
    $payload = ['content' => $content];
    
    if ($embeds) $payload['embeds'] = $embeds;
    if ($username) $payload['username'] = $username;
    
    $body = json_encode($payload);
    $timestamp = strval(round(microtime(true) * 1000));
    $signature = generateSignature($timestamp, $body, $webhookSecret);
    
    $ch = curl_init($webhookUrl);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    curl_setopt($ch, CURLOPT_HTTPHEADER, [
        'Content-Type: application/json',
        'X-Synco-Timestamp: ' . $timestamp,
        'X-Synco-Signature: ' . $signature
    ]);
    
    $response = curl_exec($ch);
    curl_close($ch);
    
    return json_decode($response, true);
}

// Utilisation
$result = sendMessage('Bonjour depuis PHP !', [
    ['title' => '✅ Test', 'description' => 'OK', 'color' => '#28a745']
]);
print_r($result);
?>
```

---

### **Go**

```go
package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/ioutil"
	"net/http"
	"strconv"
	"time"
)

const (
	webhookURL    = "https://api.synco.fr/api/webhooks/{webhookId}/{token}"
	webhookSecret = "VotreSecretSuperSecret1234567890"
)

// Générer une signature HMAC
func generateSignature(timestamp string, body string, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(timestamp + body))
	return "t=" + timestamp + ",v1=" + hex.EncodeToString(mac.Sum(nil))
}

// Envoyer un message
func sendMessage(content string) (map[string]interface{}, error) {
	payload := map[string]interface{}{
		"content": content,
	}
	
	body, _ := json.Marshal(payload)
	timestamp := strconv.FormatInt(time.Now().UnixNano()/1e6, 10)
	signature := generateSignature(timestamp, string(body), webhookSecret)
	
	client := &http.Client{}
	req, _ := http.NewRequest("POST", webhookURL, bytes.NewBuffer(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Synco-Timestamp", timestamp)
	req.Header.Set("X-Synco-Signature", signature)
	
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	
	var result map[string]interface{}
	json.NewDecoder(resp.Body).Decode(&result)
	
	return result, nil
}

func main() {
	result, err := sendMessage("Bonjour depuis Go !")
	if err != nil {
		fmt.Println("Error:", err)
		return
	}
	fmt.Println("Result:", result)
}
```

---

### **Bash / cURL**

```bash
#!/bin/bash

# Configuration
WEBHOOK_URL="https://api.synco.fr/api/webhooks/{webhookId}/{token}"
WEBHOOK_SECRET="VotreSecretSuperSecret1234567890"

# Envoyer un message simple
send_simple_message() {
  local content="$1"
  local timestamp=$(date +%s%3N)
  local body=$(jq -n --arg content "$content" '{content: $content}')
  
  # Générer la signature
  local signature=$(echo -n "${timestamp}${body}" | \
    openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | \
    cut -d' ' -f2)
  
  curl -X POST "$WEBHOOK_URL" \
    -H 'Content-Type: application/json' \
    -H "X-Synco-Timestamp: ${timestamp}" \
    -H "X-Synco-Signature: t=${timestamp},v1=${signature}" \
    -d "$body"
}

# Envoyer un message avec embed
send_embed_message() {
  local content="$1"
  local title="$2"
  local description="$3"
  local timestamp=$(date +%s%3N)
  
  local body=$(jq -n \
    --arg content "$content" \
    --arg title "$title" \
    --arg description "$description" \
    '{
      content: $content,
      embeds: [{
        title: $title,
        description: $description,
        color: "#28a745"
      }]
    }')
  
  local signature=$(echo -n "${timestamp}${body}" | \
    openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | \
    cut -d' ' -f2)
  
  curl -X POST "$WEBHOOK_URL" \
    -H 'Content-Type: application/json' \
    -H "X-Synco-Timestamp: ${timestamp}" \
    -H "X-Synco-Signature: t=${timestamp},v1=${signature}" \
    -d "$body"
}

# Utilisation
send_simple_message "Bonjour depuis Bash !"
send_embed_message "Notification" "✅ Test réussi" "Tout fonctionne correctement"
```

---

## 📚 **Référence API Complète**

---

### **Gestion des Webhooks**

#### **Créer un Webhook**

```
POST /api/space/{spaceId}/webhooks
```

**Headers:**
```
Authorization: Bearer {jwt_token}
Content-Type: application/json
```

**Body:**
```json
{
  "name": "Mon Webhook",
  "description": "Description optionnelle",
  "permissions": ["send_messages", "send_embeds"],
  "e2eeEnabled": false
}
```

**Permissions disponibles:**
- `send_messages` - Envoyer des messages textuels
- `send_embeds` - Envoyer des embeds
- `send_attachments` - Envoyer des pièces jointes
- `manage_webhook` - Modifier le webhook
- `view_stats` - Voir les statistiques

**Réponse (201 Created):**
```json
{
  "success": true,
  "webhook": {
    "id": "clxxxxx...",
    "workspaceId": "...",
    "name": "Mon Webhook",
    "description": "Description optionnelle",
    "token": "AbCdEfGhIjKlMnOpQrStUvWx",
    "secret": "VotreSecret123...",  // ⚠️ À conserver !
    "url": "https://api.synco.fr/api/webhooks/clxxxxx.../AbCdEfGhIj...",
    "e2eeEnabled": false,
    "publicKey": null,
    "keyIv": null,
    "permissions": ["send_messages", "send_embeds"],
    "isActive": true,
    "createdAt": "2026-06-26T10:00:00.000Z"
  }
}
```

---

#### **Lister les Webhooks**

```
GET /api/space/{spaceId}/webhooks
```

**Headers:**
```
Authorization: Bearer {jwt_token}
```

**Réponse (200 OK):**
```json
{
  "success": true,
  "webhooks": [
    {
      "id": "clxxxxx...",
      "name": "Mon Webhook",
      "url": "https://api.synco.fr/api/webhooks/clxxxxx.../AbCdEfGhIj...",
      "secret": "***",  // Toujours masqué
      "isActive": true,
      "usageCount": 42
    }
  ]
}
```

---

#### **Obtenir un Webhook**

```
GET /api/webhooks/{webhookId}
```

**Headers:**
```
Authorization: Bearer {jwt_token}
```

**Réponse (200 OK):** Similaire à la création, mais `secret` est masqué.

---

#### **Mettre à jour un Webhook**

```
PUT /api/webhooks/{webhookId}
```

**Headers:**
```
Authorization: Bearer {jwt_token}
Content-Type: application/json
```

**Body (exemples):**
```json
{
  "name": "Nouveau nom",
  "isActive": false,
  "permissions": ["send_messages"]
}
```

---

#### **Régénérer le Token**

```
POST /api/webhooks/{webhookId}/regenerate
```

**Headers:**
```
Authorization: Bearer {jwt_token}
```

**Réponse (200 OK):**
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

⚠️ **L'ancien token et secret deviennent invalides !**

---

#### **Supprimer un Webhook**

```
DELETE /api/webhooks/{webhookId}
```

**Headers:**
```
Authorization: Bearer {jwt_token}
```

**Réponse (200 OK):**
```json
{
  "success": true,
  "message": "Webhook deleted successfully"
}
```

---

#### **Statistiques d'un Webhook**

```
GET /api/webhooks/{webhookId}/stats
```

**Headers:**
```
Authorization: Bearer {jwt_token}
```

**Réponse (200 OK):**
```json
{
  "success": true,
  "stats": {
    "totalCalls": 150,
    "successCount": 145,
    "errorCount": 5,
    "lastUsedAt": "2026-06-26T10:30:00.000Z",
    "lastErrorAt": "2026-06-25T08:15:00.000Z",
    "createdAt": "2026-06-20T14:00:00.000Z"
  }
}
```

---

### **Réception des Messages**

#### **Envoyer un Message (PUBLIC)**

```
POST /api/webhooks/{webhookId}/{token}
```

**Headers:**
```
Content-Type: application/json
X-Synco-Signature: t=1234567890,v1=abc123... (optionnel)
X-Synco-Timestamp: 1234567890 (optionnel)
```

**Body:** Voir [Structure des Payloads JSON](#-structure-des-payloads-json)

**Réponse (200 OK):**
```json
{
  "success": true,
  "messageId": "cl1234567890abcdef",
  "threadId": "cl0987654321fedcba",
  "receivedAt": "2026-06-26T14:30:00.000Z"
}
```

---

## 🧪 **Test et Dépannage**

### **Test de base**

```bash
# Tester avec un message simple
curl -X POST \
  https://api.synco.fr/api/webhooks/{webhookId}/{token} \
  -H 'Content-Type: application/json' \
  -d '{"content": "Test message from cURL"}'
```

**Attendu:** HTTP 200 avec un `messageId` dans la réponse.

---

### **Vérifier les logs**

```bash
# Voir les statistiques du webhook
curl -X GET \
  https://api.synco.fr/api/webhooks/{webhookId}/stats \
  -H 'Authorization: Bearer {jwt_token}'
```

---

### **Erreurs courantes**

| Erreur | Code HTTP | Cause | Solution |
|--------|-----------|-------|----------|
| Invalid token | 401 | Token incorrect | Vérifiez l'URL |
| Webhook not found | 404 | Webhook ID invalide | Vérifiez l'ID |
| Invalid signature | 401 | Signature HMAC invalide | Vérifiez le secret et la génération |
| Rate limited | 429 | Trop de requêtes | Attendez 1 minute |
| Payload too large | 413 | Payload > 1MB | Réduisez la taille |
| Validation error | 400 | Payload mal formaté | Validez le JSON |

---

## 💡 **Bonnes Pratiques pour Développeurs**

### **1. Sécurité**

✅ **Toujours utiliser HTTPS** pour les requêtes
✅ **Utiliser la signature HMAC** pour une sécurité optimale
✅ **Valider les réponses** (HTTP 200 = succès)
✅ **Ne pas exposer** le secret dans votre code source
✅ **Utiliser des variables d'environnement** pour stocker le secret

❌ **Ne pas** inclure le secret dans l'URL
❌ **Ne pas** utiliser de timestamps trop anciens
❌ **Ne pas** ignorer les erreurs 429 (rate limiting)

---

### **2. Performance**

✅ **Grouper les notifications** (ex: 1 message pour 10 événements)
✅ **Utiliser les embeds** pour une meilleure organisation
✅ **Limiter la fréquence** pour éviter le rate limiting
✅ **Utiliser `_synco.targetThreadId`** pour cibler un thread spécifique

---

### **3. Fiabilité**

✅ **Implémenter les retry** avec backoff exponentiel
✅ **Gérer les erreurs 429** (rate limiting) avec attente
✅ **Logger les erreurs** pour le débogage
✅ **Valider le payload** avant l'envoi

---

### **4. Intégration**

✅ **Documenter l'intégration** dans votre service
✅ **Fournir des exemples** pour les utilisateurs
✅ **Tester avec différents formats** (simple, embeds, GitHub)
✅ **Respecter le rate limiting** (100/min/webhook)

---

### **5. Chiffrement E2EE**

✅ **Utiliser E2EE** pour les messages sensibles
✅ **Gérer les erreurs de déchiffrement** côté client
✅ **Ne pas oublier** de chiffrer le nonce
✅ **Valider** que le webhook a E2EE activé

---

## 📎 **Ressources**

- **[Documentation Utilisateur](webhook_for_user.md)** - Guide pour les utilisateurs finaux
- **[Spécification Technique](../../vibe/features/WEBHOOKS_FEATURE.md)** - Détails d'implémentation
- **[Guide de Développement Synco](../../vibe/guide.md)** - Conventions et bonnes pratiques

---

## 🆘 **Support**

Pour toute question technique:
- Consultez cette documentation
- Vérifiez les **logs d'audit** de votre webhook
- Contactez l'équipe Synco via votre administrateur

---

*Documentation générée par Mistral Vibe pour Synco - 26 Juin 2026*
