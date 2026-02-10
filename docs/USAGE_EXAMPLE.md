/**
 * EXEMPLE D'UTILISATION - CLIENT SOCKET.IO
 * 
 * Cet exemple montre comment un client peut interagir avec l'API SilverTeams
 * en temps réel via Socket.io avec chiffrement E2EE.
 */

import { io } from 'socket.io-client';

// =====================================================
// 1. INITIALISATION
// =====================================================

// Obtenir le JWT Clerk depuis le contexte d'authentification
const clerkJwt = localStorage.getItem('clerk_jwt'); // À adapter

// Connecter au serveur WebSocket
const socket = io('http://localhost:3000', {
  auth: {
    token: clerkJwt,
    userId: 'USER_ID_FROM_CLERK', // À remplacer
  },
  reconnection: true,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 5000,
  reconnectionAttempts: 5,
});

// =====================================================
// 2. ÉVÉNEMENTS DE CONNEXION
// =====================================================

socket.on('connect', () => {
  console.log('✓ Connecté au serveur WebSocket');
});

socket.on('disconnect', () => {
  console.log('✗ Déconnecté du serveur');
});

socket.on('error', (error) => {
  console.error('Erreur Socket.io:', error);
});

// =====================================================
// 3. REJOINDRE UN CANAL
// =====================================================

function joinChannel(channelId: string) {
  socket.emit('channel:join', { channelId }, (acknowledgement: any) => {
    console.log(`Rejoint le canal ${channelId}`);
  });
}

// Utilisation
joinChannel('550e8400-e29b-41d4-a716-446655440000');

// =====================================================
// 4. QUITTER UN CANAL
// =====================================================

function leaveChannel(channelId: string) {
  socket.emit('channel:leave', { channelId });
  console.log(`Quitté le canal ${channelId}`);
}

// =====================================================
// 5. ENVOYER UN MESSAGE CHIFFRÉ
// =====================================================

/**
 * Fonction utilitaire: Générer une clé AES-256 et chiffrer
 */
async function encryptMessageContent(
  plaintext: string,
): Promise<{
  encryptedContent: string;
  encryptionIV: string;
  authTag: string;
}> {
  // Générer une clé AES-256
  const aesKey = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt']
  );

  // Générer IV aléatoire (96 bits)
  const iv = crypto.getRandomValues(new Uint8Array(12));

  // Chiffrer le message
  const encoder = new TextEncoder();
  const messageBuffer = encoder.encode(plaintext);

  const encryptedBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    messageBuffer
  );

  // Extraire ciphertext et authTag
  const encryptedArray = new Uint8Array(encryptedBuffer);
  const ciphertext = encryptedArray.slice(0, -16);
  const authTag = encryptedArray.slice(-16);

  return {
    encryptedContent: btoa(String.fromCharCode(...ciphertext)),
    encryptionIV: btoa(String.fromCharCode(...iv)),
    authTag: btoa(String.fromCharCode(...authTag)),
  };
}

/**
 * Envoyer un message chiffré
 */
async function sendMessage(
  channelId: string,
  plaintext: string,
): Promise<void> {
  try {
    // Chiffrer le message
    const { encryptedContent, encryptionIV, authTag } =
      await encryptMessageContent(plaintext);

    // Envoyer via Socket.io
    socket.emit('message:send', {
      channelId,
      encryptedContent,
      encryptionIV,
      authTag,
      contentType: 'text/plain',
    });

    console.log('✓ Message envoyé (chiffré)');
  } catch (error) {
    console.error('✗ Erreur lors du chiffrement:', error);
  }
}

// Utilisation
await sendMessage(
  '550e8400-e29b-41d4-a716-446655440000',
  'Bonjour SilverTeams!'
);

// =====================================================
// 6. RECEVOIR DES MESSAGES
// =====================================================

/**
 * Fonction utilitaire: Déchiffrer un message reçu
 */
async function decryptMessageContent(
  encryptedContent: string,
  encryptionIV: string,
  authTag: string,
  privateKey: CryptoKey, // Clé privée locale
): Promise<string> {
  try {
    // Décoder depuis base64
    const ciphertext = Uint8Array.from(
      atob(encryptedContent),
      (c) => c.charCodeAt(0)
    );
    const iv = Uint8Array.from(atob(encryptionIV), (c) => c.charCodeAt(0));
    const tag = Uint8Array.from(atob(authTag), (c) => c.charCodeAt(0));

    // Recombiner ciphertext + tag
    const encryptedBuffer = new Uint8Array(ciphertext.length + tag.length);
    encryptedBuffer.set(ciphertext);
    encryptedBuffer.set(tag, ciphertext.length);

    // Déchiffrer (NOTE: Dans un vrai scénario, la clé AES serait récupérée/dérivée)
    const aesKey = await getAESKeyForDecryption(); // À implémenter

    const decryptedBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      aesKey,
      encryptedBuffer
    );

    // Décoder en texte
    const decoder = new TextDecoder();
    return decoder.decode(decryptedBuffer);
  } catch (error) {
    console.error('✗ Erreur lors du déchiffrement:', error);
    throw error;
  }
}

/**
 * Écouter les nouveaux messages
 */
socket.on('message:new', async (message: any) => {
  try {
    console.log('📨 Nouveau message reçu');
    console.log(`Expéditeur: ${message.sender.username}`);

    // Déchiffrer le contenu
    const plaintext = await decryptMessageContent(
      message.encryptedContent,
      message.encryptionIV,
      message.authTag,
      privateKey
    );

    console.log(`Contenu: ${plaintext}`);
    console.log(`Créé à: ${new Date(message.createdAt).toLocaleString()}`);

    // Afficher dans l'interface utilisateur
    displayMessageInUI({
      id: message.id,
      sender: message.sender.username,
      content: plaintext,
      timestamp: message.createdAt,
    });
  } catch (error) {
    console.error('✗ Impossible de traiter le message:', error);
  }
});

// =====================================================
// 7. INDICATEUR DE FRAPPE
// =====================================================

let typingTimeout: NodeJS.Timeout;

/**
 * Notifier que l'utilisateur tape
 */
function notifyTyping(channelId: string) {
  socket.emit('typing:start', { channelId });

  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => {
    socket.emit('typing:stop', { channelId });
  }, 3000);
}

/**
 * Écouter les indicateurs de frappe
 */
socket.on('user:typing', (data: { userId: string }) => {
  console.log(`${data.userId} est en train de taper...`);
});

socket.on('user:typing-stopped', (data: { userId: string }) => {
  console.log(`${data.userId} a arrêté de taper`);
});

// =====================================================
// 8. GESTION DES UTILISATEURS
// =====================================================

/**
 * Créer/mettre à jour le profil utilisateur
 */
async function createUserProfile(
  username: string,
  publicKey: string,
  displayName: string
) {
  try {
    const response = await fetch('/api/v1/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clerkJwt}`,
      },
      body: JSON.stringify({
        username,
        publicKey,
        displayName,
      }),
    });

    const data = await response.json();
    console.log('✓ Profil créé:', data);
    return data;
  } catch (error) {
    console.error('✗ Erreur création profil:', error);
  }
}

/**
 * Récupérer la clé publique d'un utilisateur
 */
async function getUserPublicKey(userId: string): Promise<string> {
  try {
    const response = await fetch(`/api/v1/users/${userId}/public-key`);
    const data = await response.json();
    return data.data.publicKey;
  } catch (error) {
    console.error('✗ Erreur récupération clé publique:', error);
    throw error;
  }
}

// =====================================================
// 9. GESTION DES ORGANISATIONS
// =====================================================

/**
 * Créer une organisation
 */
async function createOrganization(
  name: string,
  slug: string,
  description?: string
) {
  try {
    const response = await fetch('/api/v1/organizations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clerkJwt}`,
      },
      body: JSON.stringify({
        name,
        slug,
        description,
        isPrivate: true,
        enforceE2EE: true,
        dataLocation: 'EU',
      }),
    });

    const data = await response.json();
    console.log('✓ Organisation créée:', data);
    return data;
  } catch (error) {
    console.error('✗ Erreur création organisation:', error);
  }
}

// =====================================================
// 10. GESTION DES CANAUX
// =====================================================

/**
 * Créer un canal
 */
async function createChannel(
  organizationId: string,
  name: string,
  type: 'TEXT' | 'VOICE' | 'VIDEO' = 'TEXT'
) {
  try {
    const response = await fetch('/api/v1/channels', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clerkJwt}`,
      },
      body: JSON.stringify({
        organizationId,
        name,
        type,
        isPrivate: false,
        enforceE2EE: true,
      }),
    });

    const data = await response.json();
    console.log('✓ Canal créé:', data);
    return data;
  } catch (error) {
    console.error('✗ Erreur création canal:', error);
  }
}

/**
 * Récupérer les messages d'un canal
 */
async function getChannelMessages(
  channelId: string,
  limit: number = 50,
  offset: number = 0
) {
  try {
    const params = new URLSearchParams({
      limit: limit.toString(),
      offset: offset.toString(),
    });

    const response = await fetch(
      `/api/v1/channels/${channelId}/messages?${params}`,
      {
        headers: {
          Authorization: `Bearer ${clerkJwt}`,
        },
      }
    );

    const data = await response.json();
    return data.data;
  } catch (error) {
    console.error('✗ Erreur récupération messages:', error);
  }
}

// =====================================================
// EXEMPLE DE WORKFLOW COMPLET
// =====================================================

async function exampleWorkflow() {
  console.log('🚀 Démonstration SilverTeams API\n');

  // 1. Créer un profil utilisateur
  console.log('1️⃣  Création du profil...');
  await createUserProfile(
    'john_doe',
    'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA...',
    'John Doe'
  );

  // 2. Créer une organisation
  console.log('\n2️⃣  Création de l\'organisation...');
  const org = await createOrganization('Acme Corp', 'acme-corp', 'Ma super organisation');

  // 3. Créer un canal
  console.log('\n3️⃣  Création du canal...');
  const channel = await createChannel(org.data.id, 'général', 'TEXT');

  // 4. Rejoindre le canal
  console.log('\n4️⃣  Rejoindre le canal...');
  joinChannel(channel.data.id);

  // 5. Envoyer un message
  console.log('\n5️⃣  Envoi d\'un message...');
  await sendMessage(channel.data.id, 'Bienvenue dans SilverTeams! 🎉');

  // 6. Récupérer les messages (historique)
  console.log('\n6️⃣  Récupération de l\'historique...');
  const messages = await getChannelMessages(channel.data.id);
  console.log(`Nombre de messages: ${messages.length}`);

  console.log('\n✅ Démonstration complétée!');
}

// Lancer la démonstration
exampleWorkflow().catch(console.error);

// =====================================================
// FONCTIONS UTILITAIRES À IMPLÉMENTER
// =====================================================

function displayMessageInUI(message: any) {
  // À implémenter dans votre framework UI (React, Vue, etc.)
  console.log(`[${message.timestamp}] ${message.sender}: ${message.content}`);
}

async function getAESKeyForDecryption(): Promise<CryptoKey> {
  // À implémenter - récupérer la clé AES stockée localement
  throw new Error('À implémenter');
}

export {
  socket,
  joinChannel,
  leaveChannel,
  sendMessage,
  createUserProfile,
  getUserPublicKey,
  createOrganization,
  createChannel,
  getChannelMessages,
};
