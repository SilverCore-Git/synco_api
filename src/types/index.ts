export type ThreadType = 'text' | 'vocal';

export interface Thread {
  id: string;
  categoryId: string;
  index: number;
  name: string;
  type: ThreadType;
}

export interface Category {
  id: string;
  index: number;
  name: string;
}

export interface Org {
  id: string;
  name: string;
  logo?: string;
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
}

export interface WorkSpace {
  id: string;
  org_id: string;
  name: string;
  logo?: string;
  categories: Category[];
  threads: Thread[];
}

export interface User {
  id: string;
  clerkId: string;
  email: string;
  name?: string;
  publicKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface Message {
  id: string;
  threadId: string;
  senderId: string;
  content: string; // Encrypted
  nonce: string;
  createdAt: Date;
  updatedAt: Date;
}
