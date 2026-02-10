/**
 * SERVICE SOCKET.IO - COMMUNICATION TEMPS RÉEL SÉCURISÉE
 * 
 * ARCHITECTURE DE SÉCURITÉ:
 * - Les clients se connectent au WebSocket après authentification Clerk
 * - Les messages chiffrés sont relayés sans déchiffrement serveur
 * - Les rooms Socket.io correspondent aux canaux (channel-{id})
 * - Seuls les membres du canal reçoivent les messages du canal
 */

import { Server as HTTPServer } from "http";
import { Server as SocketIOServer, Socket } from "socket.io";
import { PrismaClient } from "@prisma/client";
import { ChannelService } from "@/services/channelService";
import { UserService } from "@/services/userService";

const prisma = new PrismaClient();

export class SocketService {
  private io: SocketIOServer;
  private userSockets: Map<string, Set<string>> = new Map(); // userId -> Set of socketIds

  constructor(server: HTTPServer) {
    this.io = new SocketIOServer(server, {
      cors: {
        origin: process.env.CORS_ORIGIN || "http://localhost:3000",
        credentials: true,
      },
      pingInterval: parseInt(process.env.SOCKET_IO_PING_INTERVAL || "25000"),
      pingTimeout: parseInt(process.env.SOCKET_IO_PING_TIMEOUT || "20000"),
    });

    this.setupMiddleware();
    this.setupEventHandlers();
  }

  /**
   * Configuration des middlewares de sécurité pour Socket.io
   */
  private setupMiddleware() {
    // Middleware d'authentification
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token;
        const userId = socket.handshake.auth.userId;

        if (!userId || !token) {
          return next(new Error("Authentification requise"));
        }

        // IMPORTANT: En production, valider le token Clerk ici
        // Pour la démo, nous supposons que le client envoie userId et token valides

        socket.userId = userId;
        next();
      } catch (error) {
        next(new Error("Authentification échouée"));
      }
    });
  }

  /**
   * Configuration des gestionnaires d'événements
   */
  private setupEventHandlers() {
    this.io.on("connection", (socket: Socket) => {
      console.log(`[SOCKET] Utilisateur connecté: ${socket.userId}`);

      // Tracker l'utilisateur
      if (!this.userSockets.has(socket.userId)) {
        this.userSockets.set(socket.userId, new Set());
      }
      this.userSockets.get(socket.userId)!.add(socket.id);

      // =====================================================
      // EVENT: Rejoindre un canal
      // =====================================================
      socket.on("channel:join", async (data: { channelId: string }) => {
        try {
          const { channelId } = data;
          const roomName = `channel-${channelId}`;

          // Vérifier l'accès au canal
          const channel = await ChannelService.getChannelById(
            channelId,
            socket.userId
          );

          if (!channel) {
            socket.emit("error", {
              code: "CHANNEL_NOT_FOUND",
              message: "Canal non trouvé ou accès refusé",
            });
            return;
          }

          // Rejoindre la room Socket.io
          socket.join(roomName);
          console.log(`[SOCKET] ${socket.userId} a rejoint le canal ${channelId}`);

          // Notifier les autres membres
          this.io.to(roomName).emit("user:joined", {
            userId: socket.userId,
            timestamp: new Date().toISOString(),
          });
        } catch (error) {
          console.error("[SOCKET] Error joining channel:", error);
          socket.emit("error", {
            code: "JOIN_FAILED",
            message: "Impossible de rejoindre le canal",
          });
        }
      });

      // =====================================================
      // EVENT: Quitter un canal
      // =====================================================
      socket.on("channel:leave", (data: { channelId: string }) => {
        const { channelId } = data;
        const roomName = `channel-${channelId}`;

        socket.leave(roomName);
        console.log(`[SOCKET] ${socket.userId} a quitté le canal ${channelId}`);

        // Notifier les autres membres
        this.io.to(roomName).emit("user:left", {
          userId: socket.userId,
          timestamp: new Date().toISOString(),
        });
      });

      // =====================================================
      // EVENT: Envoyer un message chiffré
      // =====================================================
      socket.on("message:send", async (data: any) => {
        try {
          const {
            channelId,
            encryptedContent,
            encryptionIV,
            nonce,
            authTag,
            contentType,
          } = data;

          if (!channelId || !encryptedContent || !encryptionIV) {
            socket.emit("error", {
              code: "INVALID_MESSAGE",
              message: "Message invalide - contenu ou IV manquant",
            });
            return;
          }

          // Vérifier l'accès au canal
          const channel = await ChannelService.getChannelById(
            channelId,
            socket.userId
          );

          if (!channel) {
            socket.emit("error", {
              code: "CHANNEL_NOT_FOUND",
              message: "Canal non trouvé",
            });
            return;
          }

          // Récupérer les données de l'utilisateur
          const user = await UserService.getUserById(socket.userId);

          // Créer le message (via service de messagerie)
          const { MessageService } = await import("@/services/messageService");
          const message = await MessageService.createMessage(
            socket.userId,
            channelId,
            {
              encryptedContent,
              encryptionIV,
              nonce,
              authTag,
              contentType: contentType || "text/plain",
              encryptionAlgorithm: "AES-256-GCM",
            }
          );

          // Diffuser le message chiffré à tous les membres du canal
          const roomName = `channel-${channelId}`;
          this.io.to(roomName).emit("message:new", {
            id: message.id,
            channelId: message.channelId,
            senderId: message.senderId,
            sender: {
              id: user.id,
              username: user.username,
              email: user.email,
              publicKey: user.publicKey,
            },
            encryptedContent: message.encryptedContent,
            encryptionIV: message.encryptionIV,
            nonce: message.nonce,
            authTag: message.authTag,
            contentType: message.contentType,
            createdAt: message.createdAt,
          });

          console.log(
            `[SOCKET] Message envoyé au canal ${channelId} par ${socket.userId}`
          );
        } catch (error) {
          console.error("[SOCKET] Error sending message:", error);
          socket.emit("error", {
            code: "MESSAGE_SEND_FAILED",
            message: "Erreur lors de l'envoi du message",
          });
        }
      });

      // =====================================================
      // EVENT: Indicateur de frappe
      // =====================================================
      socket.on("typing:start", (data: { channelId: string }) => {
        const { channelId } = data;
        const roomName = `channel-${channelId}`;

        socket.to(roomName).emit("user:typing", {
          userId: socket.userId,
        });
      });

      socket.on("typing:stop", (data: { channelId: string }) => {
        const { channelId } = data;
        const roomName = `channel-${channelId}`;

        socket.to(roomName).emit("user:typing-stopped", {
          userId: socket.userId,
        });
      });

      // =====================================================
      // EVENT: Déconnexion
      // =====================================================
      socket.on("disconnect", () => {
        console.log(`[SOCKET] Utilisateur déconnecté: ${socket.userId}`);

        // Retirer du tracking
        const sockets = this.userSockets.get(socket.userId);
        if (sockets) {
          sockets.delete(socket.id);
          if (sockets.size === 0) {
            this.userSockets.delete(socket.userId);
          }
        }
      });
    });
  }

  /**
   * Obtient l'instance Socket.io
   */
  getIO(): SocketIOServer {
    return this.io;
  }

  /**
   * Envoie un message à un utilisateur spécifique
   */
  notifyUser(userId: string, event: string, data: any) {
    const socketIds = this.userSockets.get(userId);
    if (socketIds) {
      socketIds.forEach((socketId) => {
        this.io.to(socketId).emit(event, data);
      });
    }
  }

  /**
   * Envoie un message à un canal
   */
  notifyChannel(channelId: string, event: string, data: any) {
    const roomName = `channel-${channelId}`;
    this.io.to(roomName).emit(event, data);
  }
}

// Extension de Socket pour ajouter userId
declare global {
  namespace Express {
    interface Socket {
      userId?: string;
    }
  }
}
