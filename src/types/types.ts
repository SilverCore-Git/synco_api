export type ThreadType = 'text' | 'vocal';

export interface Thread {
  id: string;
  categoryId: string;
  index: number;
  name: string;
    ownerId: String;
    membersId: String[];
  type: ThreadType;
}

export interface Category {
  id: string;
  index: number;
  name: string;
    ownerId: String;
    membersId: String[];
  threads?: Thread[]; 
}

export interface Org {
  id: string;
  name: string;
  logo: string;
  ownerId: string;
  stats: {
    memberCount: number;
    onlineCount: number;
  };
  config: {
    maxNotesPerSpace: number;
    maxFileStoragePerSpace: number;
    maxUsersPerSpace: number;
    maxTotalUsers: number;
  };
  home: {
    categories: Category[];
    threads: Thread[];
  };
  members?: OrgMember[];
  spaces?: WorkSpace[];
  createdAt: string | Date;
}

export interface WorkSpace {
    id: string;
    orgId: string;
    name: string;
    logo: string; // bi | http
    ownerId: String;
    membersId: String[];
    categories: Category[];
    threads: Thread[];
}

export interface OrgMember {
  id: string;
  orgId: string;
  userId: string;
  user?: User;
  role: 'admin' | 'member' | string;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface OrgInvite {
  id: string;
  code: string;
  
  organizationId: string;
  organization?: Org;
  
  creatorId: string;
  
  maxUses: number | null; // null = utilisations illimitées
  uses: number;           // Nombre actuel d'utilisations
  
  expiresAt: Date | null; // null = n'expire jamais
  
  createdAt: Date;
  updatedAt: Date;
}

export interface User {
  id: string;
  clerkId: string;
  email: string;
  name?: string;
  publicKey?: string; // ECDH public key for E2EE
  avatarUrl?: string;
  data?: any; // { status: 'online' | 'dnd  | 'idle' | 'offline' }
  organizations?: string[];
  createdAt: string | Date;
  updatedAt: string | Date;
}

export type UserStatus = 'online' | 'dnd' | 'idle' | 'offline';

export interface Message {
  id: string;
  threadId: string;
  context: 'home' | 'workspace' | 'dm';
  senderId: string;
  content: string; 
  replyToId?: string;
  nonce: string;
  edited?: boolean;
  createdAt: string | Date;
}

