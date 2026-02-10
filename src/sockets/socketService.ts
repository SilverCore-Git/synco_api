import { Server as HTTPServer } from "http";
import { Server as SocketIOServer, Socket } from "socket.io";
import clerkClient from "@clerk/clerk-sdk-node";
import { ChannelService } from "@/services/channelService";
import { UserService } from "@/services/userService";
import { MessageService } from "@/services/messageService";


interface SilverSocket extends Socket {
  userId: string;
}

export class SocketService
{

  private io: SocketIOServer;
  private userSockets: Map<string, Set<string>> = new Map();

  constructor(server: HTTPServer)
  {

    this.io = new SocketIOServer(server, {
      cors: {
        origin: process.env.CORS_ORIGIN || "http://localhost:3000",
        credentials: true,
      },
      pingInterval: 25000,
      pingTimeout: 20000,
    });

    this.setupMiddleware();
    this.setupEventHandlers();

  }

  private setupMiddleware()
  {

    this.io.use(async (socket, next) => {

      try {

        const token = socket.handshake.auth.token;
        if (!token) return next(new Error("Authentication required"));

        const decoded = await clerkClient.verifyToken(token);
        (socket as SilverSocket).userId = decoded.sub;

        next();
      
      } 
      catch (error) {
        next(new Error("Authentication failed"));
      }

    });
  
  }

  private setupEventHandlers()
  {

    this.io.on("connection", (s: Socket) => {

      const socket = s as SilverSocket;
      const userId = socket.userId;

      // Set user to online and track their sockets
      if (!this.userSockets.has(userId))
      {
        this.userSockets.set(userId, new Set());
      }

      this.userSockets.get(userId)!.add(socket.id);

      socket.on("channel:join", async ({ channelId }: { channelId: string }) => {

        try {

          const hasAccess = await ChannelService.checkAccess(channelId, userId);
          if (!hasAccess)
          {
            socket.emit("error", { code: "ACCESS_DENIED" });
            return;
          }

          const roomName = `channel-${channelId}`;
          socket.join(roomName);
          this.io.to(roomName).emit("user:joined", { userId, timestamp: new Date() });
        
        }
        catch (error) {
          socket.emit("error", { code: "JOIN_FAILED" });
        }

      });

      socket.on("channel:leave", ({ channelId }: { channelId: string }) => {
        const roomName = `channel-${channelId}`;
        socket.leave(roomName);
        this.io.to(roomName).emit("user:left", { userId, timestamp: new Date() });
      });

      socket.on("message:send", async (data: any) => {

        try {
        
          const { channelId, encryptedContent, encryptionIV, nonce, authTag, contentType } = data;

          if (!channelId || !encryptedContent || !encryptionIV)
          {
            socket.emit("error", { code: "INVALID_PAYLOAD" });
            return;
          }

          const hasAccess = await ChannelService.checkAccess(channelId, userId);
          if (!hasAccess) return;

          const user = await UserService.getUserById(userId);
          const message = await MessageService.createMessage(userId, channelId, {
            encryptedContent,
            encryptionIV,
            nonce,
            authTag,
            contentType: contentType || "text/plain",
            channelId
          });

          const roomName = `channel-${channelId}`;

          this.io.to(roomName).emit("message:new", {
            id: message.id,
            channelId,
            senderId: userId,
            sender: {
              id: user.id,
              username: user.username,
              imageUrl: user.avatarUrl,
              publicKey: user.publicKey,
            },
            encryptedContent,
            encryptionIV,
            nonce,
            authTag,
            contentType: message.contentType,
            createdAt: message.createdAt,
          });

        }
        catch (error) {
          socket.emit("error", { code: "SEND_FAILED" });
        }

      });

      socket.on("typing:start", async ({ channelId }) => {
        const user = await UserService.getUserById(userId);
        socket.to(`channel-${channelId}`).emit("user:typing", { userId, username: user.username });
      });

      socket.on("typing:stop", ({ channelId }) => {
        socket.to(`channel-${channelId}`).emit("user:typing-stopped", { userId });
      });

      socket.on("disconnect", () => {
        const sockets = this.userSockets.get(userId);
        if (sockets)
        {
          sockets.delete(socket.id);
          if (sockets.size === 0) this.userSockets.delete(userId);
        }
      });

    });
    
  }

  public getIO(): SocketIOServer 
  {
    return this.io;
  }

  public notifyUser(userId: string, event: string, data: any)
  {
    const socketIds = this.userSockets.get(userId);
    if (socketIds) {
      socketIds.forEach(id => this.io.to(id).emit(event, data));
    }
  }

}