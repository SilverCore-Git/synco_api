import type { UserProfile } from '@/utils/userProfile.js';
export type ThreadType = 'text' | 'vocal';
export type UserStatus = 'online' | 'dnd' | 'idle' | 'offline';

export interface StoredFile {
  id: string;
  originalName: string;
  mimeType: string;
  size: number;
  encoding?: string;
  hash?: string;
  isEncrypted: boolean;
  
  ownerId: string;
  orgId: string;
  workspaceId?: string;
  messageId?: string;
  dmMessageId?: string;

  createdAt: string | Date;
  updatedAt: string | Date;
}


export interface Thread {
  id: string;
  categoryId: string;
  index: number;
  name: string;
  ownerId: string;
  membersId: string[];
  type: ThreadType;
  isReadOnly: boolean;
  isPrivate: boolean;
  writersId: string[];
  messages?: Message[];
  workspaceId?: string;
}

export interface Category {
  id: string;
  index: number;
  name: string;
  ownerId: string;
  membersId: string[];
  threads?: Thread[];
}

export interface Org {
  id: string;
  name: string;
  logo: string | null;
  ownerId: string;
  stats: {
    memberCount: number;
    onlineCount: number;
    /** Invitations nominatives en attente (elles occupent une place, PC30) ; servi par GET /:orgId
     *  à qui gère les membres (propriétaire ou ORG_MEMBERS), null sinon. */
    pendingInviteCount: number | null;
    totalStorageUsed: number;
  };
  maxUsers: number;
  maxStorage: number | string | bigint;
  config?: {
    maxUsers: number;
    maxStorage: string;
    /** Limite de membres par org (PC30). */
    memberLimit: number;
  };
  activeModules?: Record<string, unknown>;
  features: string[];
  home: {
    categories: Category[];
    threads: Thread[];
  };
  members?: OrgMember[];
  spaces?: WorkSpace[];
  files?: StoredFile[];
  createdAt: string | Date;
}

export interface WorkSpace {
  id: string;
  orgId: string;
  name: string;
  logo: string | null;
  ownerId: string;
  membersId: string[];
  categories: Category[];
  threads: Thread[];
  files?: StoredFile[];
}

export interface User {
  id: string;
  email: string;
  name: string;
  firstName?: string;
  lastName?: string;
  pseudo?: string;
  avatarUrl?: string;

  publicKey?: string; // Format JWK (string JSON)
  publicSignKey?: string; // Format JWK (string JSON) — clé d'identité ECDSA P-256 ou ML-DSA-87 (v5), FC4 §2
  encryptedPrivateKey?: string; // Base64
  keyIv?: string;           // Base64
  pinSalt?: string;           // String aléatoire
  encryptedSignPrivateKey?: string; // Base64, FC4 §2
  signKeyIv?: string;                // Base64, FC4 §2

  data?: {
    status?: UserStatus;
    [key: string]: any;
  };
  job?: string;
  profile?: UserProfile;
  description?: string;
  notificationPreferences?: any;
  files?: StoredFile[];
  
  maxOrgs?: number;
  orgMaxUsers?: number;
  orgMaxStorage?: number | string | bigint;

  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface MessageReaction {
  id: string;
  messageId: string;
  userId: string;
  emoji: string;
  createdAt: string | Date;
  user?: User;
}

export interface Message {
  id: string;
  threadId: string;
  senderId: string | null;
  content: string; // Encrypted
  context?: any;
  nonce: string;
  replyToId?: string;
  edited?: boolean;
  files?: StoredFile[];
  reactions?: MessageReaction[];
  createdAt: string | Date;
  updatedAt: string | Date;

  sender?: User;
  replyMessage?: Message | null;
  transferMessage?: Message | null;

  isWebhook?: boolean;
  webhookId?: string | null;
  webhookCreatorId?: string | null;
  webhookName?: string | null;
  webhookAvatar?: string | null;
  embeds?: any[] | null;
}

export interface DMMessageReaction {
  id: string;
  dmMessageId: string;
  userId: string;
  emoji: string;
  createdAt: string | Date;
  user?: User;
}

export interface DMMessage {
    id: string;
    recipientId: string;
    senderId: string;
    isE2EE: boolean;
    content: string;
    nonce: string;
    encryptedAesKey: string | null;
    selfEncryptedAesKey: string | null;
    createdAt: string | Date;
    updatedAt: string | Date;
    reactions?: DMMessageReaction[];

    sender?: User;
    recipient?: User;
    files?: StoredFile[];
}

export interface OrgMember {
  id: string;
  organizationId: string;
  userId: string;
  user?: User;
  role: 'admin' | 'member' | string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface Folder {
  id: string;
  name: string;
  
  orgId: string;
  workspaceId: string | null;
  
  parentId: string | null;
  
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;

  organization?: Org;
  workspace?: WorkSpace | null;
  parent?: Folder | null;
  subFolders?: Folder[];
  files?: StoredFile[];
}