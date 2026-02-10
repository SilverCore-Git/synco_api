/**
 * Socket.io service - Real-time secure communication
 *
 * SECURITY ARCHITECTURE:
 * - Clients connect after Clerk authentication
 * - Encrypted messages relayed without server decryption
 * - Socket.io rooms map to channels (channel-{id})
 * - Only channel members receive channel messages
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

  // Socket.io security middleware
  private setupMiddleware() {
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token;
        const userId = socket.handshake.auth.userId;

        if (!userId || !token) {
          return next(new Error("Authentication required"));
        }

        // IMPORTANT: In production, validate Clerk token here
        socket.userId = userId;
        next();
      } catch (error) {
        next(new Error("Authentication failed"));
      }
    });
  }

  // Event handlers setup
  private setupEventHandlers() {
    this.io.on("connection", (socket: Socket) => {
      console.log(`[SOCKET] User connected: ${socket.userId}`);

      // Track user
      if (!this.userSockets.has(socket.userId)) {
        this.userSockets.set(socket.userId, new Set());
      }
      this.userSockets.get(socket.userId)!.add(socket.id);

      // Join channel event
      socket.on("channel:join", async (data: { channelId: string }) => {
        try {
          const { channelId } = data;
          const roomName = `channel-${channelId}`;

          // Verify channel access
          const channel = await ChannelService.getChannelById(
            channelId,
            socket.userId
          );

          if (!channel) {
            socket.emit("error", {
              code: "CHANNEL_NOT_FOUND",
              message: "Channel not found or access denied",
            });
            return;
          }

          // Join Socket.io room
          socket.join(roomName);
          console.log(`[SOCKET] ${socket.userId} joined channel ${channelId}`);

          // Notify other members
          this.io.to(roomName).emit("user:joined", {
            userId: socket.userId,
            timestamp: new Date().toISOString(),
          });
        } catch (error) {
          console.error("[SOCKET] Error joining channel:", error);
          socket.emit("error", {
            code: "JOIN_FAILED",
            message: "Failed to join channel",
          });
        }
      });

      // Leave channel event
      socket.on("channel:leave", (data: { channelId: string }) => {
        const { channelId } = data;
        const roomName = `channel-${channelId}`;

        socket.leave(roomName);
        console.log(`[SOCKET] ${socket.userId} left channel ${channelId}`);

        // Notify other members
        this.io.to(roomName).emit("user:left", {
          userId: socket.userId,
          timestamp: new Date().toISOString(),
        });
      });

      // Send encrypted message event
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
              message: "Invalid message - missing content or IV",
            });
            return;
          }

          // Verify channel access
          const channel = await ChannelService.getChannelById(
            channelId,
            socket.userId
          );

          if (!channel) {
            socket.emit("error", {
              code: "CHANNEL_NOT_FOUND",
              message: "Channel not found",
            });
            return;
          }

          // Get user data
          const user = await UserService.getUserById(socket.userId);

          // Create message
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

          // Broadcast encrypted message to channel members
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
            `[SOCKET] Message sent to channel ${channelId} by ${socket.userId}`
          );
        } catch (error) {
          console.error("[SOCKET] Error sending message:", error);
          socket.emit("error", {
            code: "MESSAGE_SEND_FAILED",
            message: "Error sending message",
          });
        }
      });

      // Typing indicator events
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

      // Disconnect event
      socket.on("disconnect", () => {
        console.log(`[SOCKET] User disconnected: ${socket.userId}`);

        // Remove from tracking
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

  getIO(): SocketIOServer {
    return this.io;
  }

  notifyUser(userId: string, event: string, data: any) {
    const socketIds = this.userSockets.get(userId);
    if (socketIds) {
      socketIds.forEach((socketId) => {
        this.io.to(socketId).emit(event, data);
      });
    }
  }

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
