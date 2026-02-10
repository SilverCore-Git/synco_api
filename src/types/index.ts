// Extension du type Express.Request pour ajouter les données Clerk
import { Request } from "express";

// Interface pour les données utilisateur Clerk
export interface ClerkUser {
  id: string;
  email: string | null;
  emailAddresses: Array<{ emailAddress: string }>;
  firstName: string | null;
  lastName: string | null;
  publicMetadata: Record<string, unknown>;
}

// Extension de Express.Request
declare global {
  namespace Express {
    interface Request {
      auth?: {
        userId: string;
        sessionId: string;
      };
      user?: ClerkUser;
    }
  }
}

// Types pour les erreurs API
export interface ApiError {
  code: string;
  message: string;
  statusCode: number;
  details?: Record<string, unknown>;
}

// Types pour les réponses API
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: ApiError;
  timestamp: string;
}

// Types Socket.io
export interface SocketUser {
  id: string;
  email: string;
  username: string;
  publicKey: string;
}

export interface MessagePayload {
  channelId: string;
  encryptedContent: string;
  encryptionIV: string;
  nonce?: string;
  authTag?: string;
  contentType: string;
}

export interface DecryptedMessage {
  id: string;
  channelId: string;
  senderId: string;
  sender: SocketUser;
  encryptedContent: string;
  encryptionIV: string;
  nonce?: string;
  authTag?: string;
  createdAt: Date;
}

export enum ChannelType {
  TEXT = "TEXT",
  VOICE = "VOICE",
  VIDEO = "VIDEO",
}
