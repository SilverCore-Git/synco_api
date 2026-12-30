import { z } from 'zod';
import { userProfileSchema } from '@/utils/userProfile.js';

// E2EE v5 (inventaire §4.3) : bornes valables pour les deux générations de clés.
/** Signature en base64 : ECDSA P-256 (88 caractères) ou ML-DSA-87 (6 172, la plus longue). */
export const SIGNATURE_B64_MAX = 6200;
export const signatureB64 = z.string().max(SIGNATURE_B64_MAX);
/** Clé publique de signature : JWK EC P-256, ou AKP ML-DSA-87 (≈ 3 500 caractères). */
export const publicSignKeyField = z.string().min(1).max(4000);
/**
 * E2EE v5 (D19) : identifiant de salon tiré par le client, UUID en minuscules (crypto.randomUUID), pour
 * lier le scellé de la clé à `thread:<id>` dès la création. Les salons existants gardent leur cuid.
 */
export const clientThreadIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** Identifiant d'un salon existant : cuid (tiré par le serveur) ou UUID (tiré par le client, D19). */
export const threadIdSchema = z.union([z.string().cuid(), clientThreadIdSchema]);

// Organization validators
export const createOrgSchema = z.object({
  name: z.string().min(1).max(255),
  logo: z.string().optional(),
});

export const updateOrgSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  logo: z.string().optional(),
  activeModules: z.record(z.string(), z.any()).optional(),
});

export const updateOrgStatsSchema = z.object({
  memberCount: z.number().int().min(0).optional(),
  onlineCount: z.number().int().min(0).optional(),
});

export const updateOrgConfigSchema = z.object({
  maxNotesPerSpace: z.number().int().positive().optional(),
  maxFileStoragePerSpace: z.number().int().positive().optional(),
  maxUsersPerSpace: z.number().int().positive().optional(),
  maxTotalUsers: z.number().int().positive().optional(),
});

// E2EE validators
const baseE2EEFields = {
  iv: z.string().min(10).max(100),
  pinSalt: z.string().min(10).max(100),
  publicKey: z.string().min(100),
  encryptedPrivateKey: z.string().min(100),
};

// verifier/wrapSecret are only meaningful for the v3 PIN scheme (pinSalt
// prefixed "v3:") — required there, forbidden otherwise, so a client can
// never create an orphaned UserPinSecret row for a legacy/v2 account.
export const initE2EESchema = z.object({
  ...baseE2EEFields,
  verifier: z.string().min(20).max(200).optional(),
  wrapSecret: z.string().min(20).max(200).optional(),
}).superRefine((data, ctx) => {
  const isV3 = data.pinSalt.startsWith('v3:');
  if (isV3 && (!data.verifier || !data.wrapSecret)) {
    ctx.addIssue({ code: 'custom', path: ['verifier'], message: 'verifier and wrapSecret are required for v3 pinSalt' });
  }
  if (!isV3 && (data.verifier || data.wrapSecret)) {
    ctx.addIssue({ code: 'custom', path: ['verifier'], message: 'verifier/wrapSecret must not be sent for non-v3 pinSalt' });
  }
});

export const resetE2EESchema = initE2EESchema; // Same fields needed for reset

export const pinResetConfirmSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
}).strict();

// Migration d'un compte au PIN legacy (4 chiffres, PBKDF2 100 000, tout
// côté client) vers le schéma v3 assisté par le serveur (synco_app audit
// FC2). La paire de clés ne change pas : seul l'emballage de la clé privée.
export const migratePinV3Schema = z.object({
  pinSalt: z.string().startsWith('v3:').max(200),
  iv: z.string().min(1).max(200),
  encryptedPrivateKey: z.string().min(1).max(20000),
  verifier: z.string().min(20).max(200),
  wrapSecret: z.string().min(20).max(200),
}).strict();

export const pinUnlockSchema = z.object({
  verifier: z.string().min(20).max(200),
});

// WorkSpace validators
export const createWorkSpaceSchema = z.object({
  name: z.string().min(1).max(255),
  logo: z.string().optional(),
  membersId: z.array(z.string()).optional(),
});

export const updateWorkSpaceSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  logo: z.string().optional(),
});

// Folder & File validators
export const folderNameSchema = z.string().min(1).max(255).regex(/^[^<>:"/\\|?*]+$/, "Nom de dossier invalide");

export const createFolderSchema = z.object({
  name: folderNameSchema,
  // Lus par le handler mais absents du schéma jusqu'ici : ils ne passaient
  // que parce que la validation n'était pas stricte (audits P18, P23).
  parentId: z.string().min(1).nullable().optional(),
  orgId: z.string().min(1),
});

// Renommage / recoloration d'un dossier : `color` n'était jamais validé
// (audit QA12).
export const updateFolderSchema = z.object({
  name: z.string().min(1).max(255).regex(/^[^<>:"/\\|?*]+$/, "Nom de dossier invalide"),
  // Nom de couleur (palette de EditFolder.vue) ou hex : jamais une chaîne
  // libre interpolée dans une classe CSS côté client.
  color: z.string().regex(/^(?:[a-z]{1,16}|#[0-9a-fA-F]{6})$/),
  orgId: z.string().min(1).optional(),
});

export const moveFileSchema = z.object({
  // Lu par le handler mais absent du schéma jusqu'ici (audit P23).
  fileId: z.string().min(1),
  folderId: z.string().cuid().nullable().optional(),
});

// Category validators
export const createCategorySchema = z.object({
  name: z.string().min(1).max(255),
  index: z.number().int().min(0),
});

export const updateCategorySchema = z.object({
  name: z.string().min(1).max(255).optional(),
  index: z.number().int().min(0).optional(),
});

// Thread validators
export const createThreadSchema = z.object({
  // Absent : identifiant tiré par le serveur (cuid), comme avant.
  id: clientThreadIdSchema.optional(),
  name: z.string().min(1).max(255),
  type: z.enum(['text', 'vocal']),
  index: z.number().int().min(0),
  categoryId: z.string().cuid(),
  isReadOnly: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  writersId: z.array(z.string()).optional(),
  // Lus par les deux handlers de création mais absents du schéma jusqu'ici :
  // ils ne passaient que parce que la sortie Zod n'était pas réaffectée à
  // req.body (audit P23). `keys` = ThreadKey chiffrées par destinataire.
  keys: z.array(z.object({
    userId: z.string().min(1),
    encryptedKey: z.string().min(1).max(8192),
  // Au plus 500 clés par requête : dans une organisation ou un espace plus grand, le créateur envoie les
  // suivantes par lots sur POST /api/threads/:threadId/keys (THREAD_KEYS_BATCH_MAX, threadKeyBatchService.ts).
  })).max(500).optional(),
  // Liste d'accès d'un salon privé : de simples identifiants, envoyés en une fois même au-delà de 500 membres
  // (orgs de 1000 membres et plus). 10 000 identifiants tiennent avec un lot de 500 clés dans le corps de 1 Mo.
  accessMembersId: z.array(z.string().max(64)).max(10000).optional(),
  // FC4 §2 : enveloppe signée de la ThreadKey distribuée ci-dessus (une seule
  // clé, une seule signature pour tout le lot — chaque destinataire reçoit
  // le même secret sous un scellé différent). creatorId n'est jamais lu
  // du corps de la requête : c'est toujours l'appelant authentifié.
  commitment: z.string().max(200).optional(),
  signature: signatureB64.optional(),
});

export const updateThreadSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  type: z.enum(['text', 'vocal']).optional(),
  index: z.number().int().min(0).optional(),
  categoryId: z.string().cuid().optional(),
  isReadOnly: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  writersId: z.array(z.string()).optional(),
});

// Message validators
export const createMessageSchema = z.object({
  threadId: threadIdSchema,
  content: z.string().min(1), // Encrypted content
  nonce: z.string().min(1),
  // Rotation des clés (docs/plan/14 §4.2) : brut, validé par la garde d'écriture (400 invalid_body).
  keyVersion: z.unknown().optional(),
});

export const updateMessageSchema = z.object({
  content: z.string().min(1).optional(),
  nonce: z.string().min(1).optional(),
  keyVersion: z.unknown().optional(),
});

// User public key validator
export const updateUserPublicKeySchema = z.object({
  publicKey: z.string().min(1),
});

// Link preview (Open Graph embed) validator
export const linkPreviewQuerySchema = z.object({
  url: z.string().url().max(2048),
});

// FC4 §2 : clé publique d'identité de signature (JWK ECDSA P-256 ou AKP ML-DSA-87). Pas de
// contrôle d'immutabilité ici (contrairement à migratePinV3Schema) — la
// confiance sur cette clé est portée côté client par keyTrust.ts (TOFU),
// qui alerte sur tout changement ; le serveur n'est pas la source d'autorité.
// encryptedSignPrivateKey/signKeyIv sont optionnels : fournis à la création
// (initE2EE/resetE2EE) et lors de la migration d'un compte existant, mais
// PATCH /me/signKey seul (rotation, cas déjà couvert) n'a besoin que de la
// clé publique.
export const updateUserSignKeySchema = z.object({
  publicSignKey: publicSignKeyField,
  encryptedSignPrivateKey: z.string().min(1).max(2000).optional(),
  signKeyIv: z.string().min(1).max(200).optional(),
}).strict();


// invit link
export const CreateInviteSchema = z.object({
  organizationId: z.string(), // .cuid({ message: "ID d'organisation invalide" })
  maxUses: z.number().int().positive().max(10_000).optional().nullable(),
  // Même plafond que les ThreadInvite (audit L7) : 30 jours. Un lien
  // d'organisation à cent ans (876000 h, accepté avant) donne un accès de
  // membre à part entière, bien plus large (audit QA17).
  expiresInHours: z.number().positive().max(24 * 30).default(24 * 7),
});

// invitation nominative par e-mail : un seul usage, adresse figée côté
// acceptation (routes/orgs.users.ts), pas de maxUses/expiresInHours
// configurables par l'appelant (surface d'abus réduite).
export const CreateEmailInviteSchema = z.object({
  organizationId: z.string(),
  email: z.string().trim().toLowerCase().email({ message: 'Adresse e-mail invalide' }).max(255),
});

export const InviteCheckResponseSchema = z.object({
  valid: z.boolean(),
  organizationName: z.string().optional(),
  organizationLogo: z.string().url().optional().nullable(),
  error: z.enum(['EXPIRED', 'MAX_USES_REACHED', 'NOT_FOUND']).optional(),
});

// User validators
export const updateUserSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  // `email` reste hors de ce schéma : écrire la seule colonne locale ne
  // "tiendrait" pas, getUserProfile() la réécrit depuis Keycloak à chaque
  // appel (audit P25). Le changement passe par PATCH /me/email, qui écrit
  // Keycloak puis la base — sans jamais sortir l'utilisateur de Synco.
  avatarUrl: z.string().optional(),
  job: z.string().optional().nullable(),
  profile: userProfileSchema.optional(),
  description: z.string().optional().nullable(),
  notificationPreferences: z.object({
    push: z.boolean().optional(),
    email: z.boolean().optional(),
    sound: z.boolean().optional(),
    mentionsOnly: z.boolean().optional(),
    emailMode: z.enum(['all', 'mentions']).optional(),
    // Catégorie « Agent IA » (PC25), objet complet remplacé à chaque écriture.
    agent: z.object({
      enabled: z.boolean(),
      question: z.boolean(),
      plan: z.boolean(),
      missingKey: z.boolean(),
      done: z.boolean(),
      failed: z.boolean(),
    }).strict().optional(),
  }).optional(),
  data: z.record(z.string(), z.any()).optional(),
});

export const updateUserNameSchema = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
});

// Changement d'adresse e-mail. Appliqué immédiatement par PATCH /me/email :
// pas de double opt-in sur la nouvelle adresse, donc `emailVerified` retombe
// à false côté Keycloak et l'ancienne adresse reçoit une alerte — c'est le
// seul contrôle restant si une session est détournée.
export const updateUserEmailSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(255),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
});

// Sidecar non chiffré des références <@:id>/<#:id>/<task:id>/<file:id>/<role:id>
// extraites côté client d'un message/tâche avant chiffrement — voir
// src/services/referencesService.ts.
export const referencesSidecarSchema = z.array(z.object({
  type: z.enum(['user', 'thread', 'task', 'file', 'folder', 'role']),
  id: z.string().min(1),
})).max(50);

// Reactions — borner ce champ comme tous les autres champs texte libres de
// l'API (cf. webhookValidation.ts) : sans limite, une « réaction » pouvait
// peser 1 Mo, être persistée sans plafond de lignes par message (unicité sur
// (messageId, userId, emoji)) et rediffusée à toute la room à chaque
// chargement d'historique (audit P24). 16 caractères couvrent les séquences
// emoji composées (ZWJ, modificateurs de teint, drapeaux).
export const reactionSchema = z.object({
  emoji: z.string().min(1).max(16),
});


// ---------------------------------------------------------------------------
// E2EE v4 (multi-appareil)
// ---------------------------------------------------------------------------

const v4Platform = z.enum(['web', 'ios', 'android', 'desktop']);
// Preuve de possession de l'identité : signature ECDSA P-256 ou ML-DSA-87 en base64 (audit V4A1).
const v4Proof = z.string().min(80).max(SIGNATURE_B64_MAX);
export const v4ProofSchema = z.object({ proof: v4Proof.optional() }).strict().optional();
const v4Jwk = z.string().min(50).max(3000);      // JWK ECDH P-256, ou AKP ML-KEM-1024 (≈ 2 140 caractères, E2EE v5)
const v4Envelope = z.string().min(20).max(4096);
const v4Blob = z.string().min(1).max(20000);

export const v4DeviceSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(64),
  platform: v4Platform,
  publicKey: v4Jwk,
  // Signature (ECDSA P-256 ou ML-DSA-87, base64) de la clé de signature d'identité du compte.
  certificate: z.string().min(80).max(SIGNATURE_B64_MAX),
  envelope: v4Envelope,
}).strict();

export const v4IdentitySchema = z.object({
  encryptedPrivateKey: v4Blob,
  keyIv: z.string().min(10).max(100),
  encryptedSignPrivateKey: v4Blob,
  signKeyIv: z.string().min(10).max(100),
}).strict();

export const v4InitSchema = z.object({
  device: v4DeviceSchema,
  identity: v4IdentitySchema.extend({
    // Compte neuf : clés publiques fournies. Migration : doivent égaler celles déjà stockées.
    publicKey: z.string().min(1).max(5000),
    publicSignKey: publicSignKeyField,
  }).strict(),
  recoveryEnvelope: v4Envelope.optional(),
  // Migration depuis v3 : preuve du PIN actuel (même vérificateur que /me/pin/unlock).
  verifier: z.string().min(20).max(200).optional(),
  // Migration depuis v2 (PIN long, sans vérificateur serveur) : preuve de possession de l'identité.
  proof: z.string().min(1).max(SIGNATURE_B64_MAX).optional(),
}).strict();

// Réinitialisation de dernier recours : même contenu qu'un compte neuf (nouvelle identité).
export const v4ResetSchema = z.object({
  device: v4DeviceSchema,
  identity: v4IdentitySchema.extend({
    publicKey: z.string().min(1).max(5000),
    publicSignKey: publicSignKeyField,
  }).strict(),
  recoveryEnvelope: v4Envelope.optional(),
}).strict();

export const v4AddDeviceSchema = z.object({
  device: v4DeviceSchema,
  linkRequestId: z.string().uuid().optional(),
}).strict();

export const v4RenameDeviceSchema = z.object({
  name: z.string().trim().min(1).max(64),
}).strict();

const v4B64_32 = z.string().length(44).regex(/^[A-Za-z0-9+/]+={0,2}$/);   // 32 octets
const v4Blinded = z.string().length(44).regex(/^[A-Za-z0-9+/]+={0,2}$/);  // point P-256 compressé (33 octets)

export const v4PinRecoveryBeginSchema = z.object({ blinded: v4Blinded }).strict();
export const v4PinRecoveryCommitSchema = z.object({ setupId: z.string().uuid(), verifyHash: v4B64_32, verifyVersion: z.literal(2).optional(), envelope: v4Envelope, proof: v4Proof.optional() }).strict();
export const v4PinRecoveryEvaluateSchema = z.object({ blinded: v4Blinded }).strict();
export const v4PinRecoveryVerifySchema = z.object({ token: v4B64_32, nextVerifyHash: v4B64_32.optional() }).strict();

export const v4RotateSchema = z.object({
  removeDeviceId: z.string().uuid().optional(),
  // Plusieurs appareils d'un coup (ex. appareils non certifiés par l'identité, à purger ensemble).
  removeDeviceIds: z.array(z.string().uuid()).max(20).optional(),
  identity: v4IdentitySchema,
  recoveryEnvelope: v4Envelope.optional(),
  // Récupération par PIN active : AK rescellée sous la même clé (le client a refait les deux OPRF).
  // Absente alors que la récupération par PIN existe : elle est désactivée (l'ancienne enveloppe
  // ne contiendrait plus la bonne AK).
  pinRecoveryEnvelope: v4Envelope.optional(),
  // Archive des anciennes clés d'identité, rescellée sous la nouvelle AK (obligatoire si elle existe).
  identityArchive: z.string().min(20).max(200000).optional(),
  proof: v4Proof.optional(),
  envelopes: z.array(z.object({ deviceId: z.string().uuid(), envelope: v4Envelope }).strict()).min(1).max(30),
}).strict();

// Anciennes clés de signature reconnues par la clé actuelle : empreintes SHA-256 (hex minuscule) et signature.
export const v4PredecessorsSchema = z.object({
  keys: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(64),
  signature: z.string().min(80).max(SIGNATURE_B64_MAX),
}).strict();

export const v4RotateIdentitySchema = z.object({
  transition: z.object({
    seq: z.number().int().min(0).max(10000),
    publicKey: z.string().min(1).max(5000),
    publicSignKey: publicSignKeyField,
    signature: z.string().min(80).max(SIGNATURE_B64_MAX),
    predecessors: v4PredecessorsSchema.optional(),
  }).strict(),
  identity: v4IdentitySchema,
  // Un certificat neuf (signé par la NOUVELLE identité) et une enveloppe par appareil restant.
  // `publicKey` : seulement au passage v4 → v5, la clé ML-KEM préparée par l'appareil (D45) qui remplace sa clé ECDH.
  devices: z.array(z.object({ deviceId: z.string().uuid(), publicKey: v4Jwk.optional(), envelope: v4Envelope, certificate: z.string().min(80).max(SIGNATURE_B64_MAX) }).strict()).min(1).max(30),
  removeDeviceIds: z.array(z.string().uuid()).max(20).optional(),
  recoveryEnvelope: v4Envelope.optional(),
  pinRecoveryEnvelope: v4Envelope.optional(),
  identityArchive: z.string().min(20).max(200000),
  proof: v4Proof.optional(),
}).strict();

export const v4RecoverySchema = z.object({
  recoveryEnvelope: v4Envelope,
  proof: v4Proof.optional(),
}).strict();

export const v4LinkCreateSchema = z.object({
  id: z.string().uuid(),
  publicKey: v4Jwk,
  name: z.string().trim().min(1).max(64),
  platform: v4Platform,
}).strict();

export const v4LinkAnswerSchema = z.object({
  // Clé ECDH éphémère de l'appareil qui répond ; absente pour une liaison ML-KEM (v5, D34).
  responderPublicKey: v4Jwk.optional(),
  envelope: v4Envelope,
  proof: v4Proof.optional(),
}).strict();

// ── E2EE v5 : certificats de clé de messages (D26) ──
const v5Mkid = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

export const v5PublishMessageKeySchema = z.object({
  deviceId: z.string().uuid(),
  // Clé ML-DSA-44 (AKP) : 1312 octets en base64url, plus l'enveloppe JSON.
  publicKey: z.string().min(1).max(2000),
  issuedAt: z.number().int().nonnegative(),
  // Signature ML-DSA-87 : 4627 octets, 6172 caractères en base64.
  certificate: z.string().length(6172).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();

/** Clé d'appareil ML-KEM-1024 préparée par un appareil v4 (D45), certifiée par l'identité v4 (ECDSA). */
export const v5PreparedDeviceKeySchema = z.object({
  publicKey: v4Jwk,
  certificate: z.string().min(80).max(SIGNATURE_B64_MAX),
}).strict();

/** Re-scellement de ses clés personnelles (P4) : MK, WK, CK et clé de session IA, scellées pour soi. */
export const v5ResealKeysSchema = z.object({
  items: z.array(z.object({
    kind: z.enum(['memory', 'whiteboard', 'ai', 'conversation']),
    // Organisation, ou conversation pour `conversation`.
    ref: z.string().min(1).max(64),
    version: z.number().int().min(1),
    encryptedKey: z.string().min(1).max(4096).startsWith('pq1:'),
    commitment: z.string().min(1).max(200).optional(),
    signature: z.string().min(1).max(SIGNATURE_B64_MAX).optional(),
  }).strict()).min(1).max(100),
  proof: v4Proof,
}).strict();

export const v5LookupMessageKeysSchema = z.object({
  mkids: z.array(v5Mkid).min(1).max(200),
}).strict();

export const v5LookupTransitionsSchema = z.object({
  userIds: z.array(z.string().min(1).max(64)).min(1).max(50),
}).strict();
