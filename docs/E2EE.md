# E2EE (Chiffrement Bout-à-Bout) - Guide d'Implémentation

## Vue d'ensemble

SilverTeams implémente un **E2EE complet** où:

1. **Chiffrement côté client**: Les messages sont chiffrés AVANT d'être envoyés
2. **Serveur opaque**: Le serveur ne déchiffre JAMAIS les messages
3. **Clés publiques distribuées**: Les clés publiques sont stockées et distribuées par le serveur
4. **Clés privées locales**: Les clés privées restent sur le client et ne quittent jamais

## Architecture Cryptographique

### Algorithme Recommandé

**AES-256-GCM** (Authenticated Encryption with Associated Data):
- Clé: 256 bits (32 bytes)
- IV (Initialization Vector): 96 bits (12 bytes)
- Tag d'authentification: 128 bits (16 bytes)
- Taille de bloc: 128 bits

### Flux de Chiffrement

```
Client A                                    Serveur                    Client B
│                                              │                           │
├─► Génère RSA 2048 ou EC P-256               │                           │
│   Public Key → Envoie au serveur            │                           │
│                                              │ Stocke Public Key A       │
│                                              │                           │
├─► Veut envoyer msg à Channel                │                           │
│   1. Récupère clé publique des membres     │                           │
│   2. Génère clé AES-256 aléatoire          │                           │
│   3. Génère IV aléatoire (12 bytes)        │                           │
│   4. Chiffre message: AES-256-GCM(msg)    │                           │
│   5. Encode tout en base64                 │                           │
│                                              │                           │
│   Envoie via Socket.io:                     │                           │
│   {                                         │                           │
│     encryptedContent: "base64...",         │                           │
│     encryptionIV: "base64...",             │                           │
│     authTag: "base64...",                  │                           │
│     nonce: "base64..."                     │                           │
│   }                                         │                           │
│                                              │ Stocke message opaque     │
│                                              │ sans déchiffrement       │
│                                              ├──────────────────────►   │
│                                              │ Relaie message chiffré   │
│                                              │                           │
│                                              │   Reçoit (même format)   │
│                                              │                           │
│                                              │ 6. Récupère clé privée  │
│                                              │    locale                │
│                                              │ 7. Déchiffre:           │
│                                              │    AES-256-GCM(msg)     │
│                                              │ 8. Vérifie authTag      │
│                                              │ 9. Affiche en clair     │
```

## Implémentation - Côté Client (TypeScript)

### 1. Initialisation des Clés

```typescript
import { webcrypto } from 'crypto';

// Générer une paire RSA-2048
async function generateKeyPair() {
  const keyPair = await webcrypto.subtle.generateKey(
    {
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true, // extractable
    ['encrypt', 'decrypt']
  );

  // Exporter les clés
  const publicKeyJwk = await webcrypto.subtle.exportKey('jwk', keyPair.publicKey);
  const privateKeyJwk = await webcrypto.subtle.exportKey('jwk', keyPair.privateKey);

  // Stocker sécurisé (IndexedDB avec chiffrement local)
  await saveToSecureStorage('privateKey', privateKeyJwk);
  
  return publicKeyJwk;
}

// Enregistrer la clé publique auprès du serveur
async function registerPublicKey(publicKey: any) {
  const response = await fetch('/api/v1/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'john_doe',
      publicKey: JSON.stringify(publicKey),
      displayName: 'John Doe',
    }),
  });

  return response.json();
}
```

### 2. Chiffrement de Message

```typescript
// Générer clé AES-256 aléatoire
async function generateAESKey() {
  return webcrypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

// Chiffrer un message
async function encryptMessage(
  message: string,
  aesKey: CryptoKey
): Promise<{
  encryptedContent: string;
  encryptionIV: string;
  authTag: string;
}> {
  // Générer IV aléatoire (96 bits pour GCM)
  const iv = webcrypto.getRandomValues(new Uint8Array(12));

  // Encoder le message
  const encoder = new TextEncoder();
  const messageBuffer = encoder.encode(message);

  // Chiffrer avec AES-256-GCM
  const encryptedBuffer = await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    messageBuffer
  );

  // Extraire le ciphertext et le tag d'authentification
  // AES-GCM ajoute le tag à la fin du ciphertext
  const encryptedArray = new Uint8Array(encryptedBuffer);
  const ciphertext = encryptedArray.slice(0, -16); // Tout sauf les 16 derniers bytes
  const authTag = encryptedArray.slice(-16); // Les 16 derniers bytes

  return {
    encryptedContent: btoa(String.fromCharCode(...ciphertext)),
    encryptionIV: btoa(String.fromCharCode(...iv)),
    authTag: btoa(String.fromCharCode(...authTag)),
  };
}

// Envoyer un message chiffré
async function sendEncryptedMessage(
  channelId: string,
  message: string,
  aesKey: CryptoKey
) {
  const { encryptedContent, encryptionIV, authTag } = await encryptMessage(
    message,
    aesKey
  );

  socket.emit('message:send', {
    channelId,
    encryptedContent,
    encryptionIV,
    authTag,
    contentType: 'text/plain',
  });
}
```

### 3. Déchiffrement de Message

```typescript
// Déchiffrer un message reçu
async function decryptMessage(
  encryptedContent: string,
  encryptionIV: string,
  authTag: string
): Promise<string> {
  // Charger la clé privée
  const privateKeyJwk = await loadFromSecureStorage('privateKey');
  const privateKey = await webcrypto.subtle.importKey(
    'jwk',
    privateKeyJwk,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt']
  );

  // Décoder les données
  const ciphertext = Uint8Array.from(atob(encryptedContent), c => c.charCodeAt(0));
  const iv = Uint8Array.from(atob(encryptionIV), c => c.charCodeAt(0));
  const tag = Uint8Array.from(atob(authTag), c => c.charCodeAt(0));

  // Recombiner ciphertext + tag pour le format GCM
  const encryptedBuffer = new Uint8Array(ciphertext.length + tag.length);
  encryptedBuffer.set(ciphertext);
  encryptedBuffer.set(tag, ciphertext.length);

  // Charger la clé AES (devrait être passée ou restockée)
  // NOTE: En production, la clé AES peut être:
  // 1. Chiffrée et stockée localement
  // 2. Récupérée d'une key server sécurisée
  // 3. Re-générée pour chaque session

  // Pour la démo, on suppose que la clé est en mémoire
  const aesKey = await loadAESKeyForDecryption();

  // Déchiffrer
  const decryptedBuffer = await webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    encryptedBuffer
  );

  // Décoder en texte
  const decoder = new TextDecoder();
  return decoder.decode(decryptedBuffer);
}

// Écouter les messages chiffrés
socket.on('message:new', async (message) => {
  try {
    const plaintext = await decryptMessage(
      message.encryptedContent,
      message.encryptionIV,
      message.authTag
    );

    console.log(`${message.sender.username}: ${plaintext}`);
  } catch (error) {
    console.error('Déchiffrement échoué:', error);
  }
});
```

## Points Critiques de Sécurité

### ✅ À Faire

- ✅ Générer IV aléatoire pour chaque message
- ✅ Utiliser AES-256-GCM (authentification incluse)
- ✅ Vérifier authTag avant utilisation (WebCrypto le fait automatiquement)
- ✅ Stocker clé privée localement (IndexedDB chiffré)
- ✅ Utiliser HTTPS/WSS en production
- ✅ Implémenter Perfect Forward Secrecy (PFS) si possible

### ❌ À ÉVITER

- ❌ Envoyer la clé privée au serveur ou au client d'un autre utilisateur
- ❌ Réutiliser le même IV
- ❌ Stocker la clé privée en localStorage sans chiffrement
- ❌ Utiliser ECB mode (seulement CBC-GCM)
- ❌ Déchiffrer côté serveur
- ❌ Faire confiance aux métadonnées (vérifier signature)

## Distribución des Clés Publiques

### Via API REST

```typescript
// Récupérer la clé publique d'un utilisateur
async function getPublicKey(userId: string) {
  const response = await fetch(`/api/v1/users/${userId}/public-key`);
  return response.json();
}
```

### Via Socket.io (broadcast)

```typescript
socket.on('user:public-key-update', (data: {
  userId: string;
  publicKey: string;
  timestamp: string;
}) => {
  // Mettre à jour le cache local
  updatePublicKeyCache(data.userId, data.publicKey);
});
```

## Scenarios de Déploiement

### 1. **Chiffrement par Utilisateur**

Chaque message est chiffré individuellement pour chaque destinataire:

```typescript
async function sendMessageToUsers(
  channelId: string,
  message: string,
  destinationUserIds: string[]
) {
  // Récupérer les clés publiques
  const publicKeys = await Promise.all(
    destinationUserIds.map(uid => getPublicKey(uid))
  );

  // Chiffrer pour chaque destinataire
  const encryptedPackets = destinationUserIds.map((uid, index) => ({
    recipientId: uid,
    encrypted: encryptMessage(message, publicKeys[index]),
  }));

  // Envoyer
  socket.emit('message:send-multi', {
    channelId,
    encryptedPackets,
  });
}
```

### 2. **Chiffrement de Groupe**

Une clé partagée pour tous les membres du canal:

```typescript
// Créer une clé de groupe
async function createChannelKey(channelId: string) {
  const groupKey = await generateAESKey();
  
  // Exporter et chiffrer pour chaque membre
  const memberKeys = await encryptKeyForAllMembers(groupKey);
  
  // Envoyer au serveur (côté contrôle)
  await setupChannelEncryption(channelId, memberKeys);
}
```

## Conséquences Fonctionnelles

| Fonctionnalité | Impact E2EE |
|---|---|
| Recherche | Impossible (contenu opaque) |
| Modération | Impossibility d'inspecter contenu |
| Sauvegarde | Obligatoire côté client |
| Perte clé | Perte d'accès définitive |
| Rotation clé | Changement complet de clé |
| Archivage | Avec clés lokales archivées |

## Ressources

- [WebCrypto API](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto)
- [NIST AES-GCM](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38d.pdf)
- [Signal Protocol](https://signal.org/docs/)
- [Double Ratchet Algorithm](https://signal.org/docs/specifications/doubleratchet/)
