export type ThreadType = 'text' | 'vocal' | 'board';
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
  boardCategory?: string;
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
  };
  maxUsers: number;
  maxStorage: number | string | bigint;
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
  pseudo?: string;
  avatarUrl?: string;

  publicKey?: string; // Format JWK (string JSON)
  encryptedPrivateKey?: string; // Base64
  keyIv?: string;           // Base64
  pinSalt?: string;           // String aléatoire

  data?: {
    status?: UserStatus;
    [key: string]: any;
  };
  job?: string;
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
  senderId: string;
  content: string; // Encrypted
  context?: any;
  nonce: string;
  replyToId?: string;
  edited?: boolean;
  files?: StoredFile[];
  reactions?: MessageReaction[];
  createdAt: string | Date;
  updatedAt: string | Date;
}

export type BoardStep = 'CONTEXT' | 'SCOPE' | 'FUNCTIONAL' | 'TECHNICAL' | 'CONSTRAINTS';
export type CardStatus = 'PENDING' | 'VALIDATED' | 'REJECTED' | 'MERGED';

export interface CardVote {
  id: string;
  cardId: string;
  userId: string;
  value: 1 | -1;
}

export interface Card {
  id: string;
  threadId: string;
  step: BoardStep;
  content: string; // Encrypted
  nonce?: string | null;
  iv?: string | null;
  authorId?: string | null;
  isAiGenerated: boolean;
  status: CardStatus;
  moderatedById?: string | null;
  moderatedAt?: string | Date | null;
  similarToCardId?: string | null;
  mergedIntoId?: string | null;
  votes?: CardVote[];
  score?: number;
  myVote?: 1 | -1 | null;
  createdAt: string | Date;
  updatedAt: string | Date;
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