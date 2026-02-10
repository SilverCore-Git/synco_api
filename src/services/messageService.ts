/**
 * Message service - E2EE complete
 *
 * SECURITY POLICY - CRITICAL:
 * - Server NEVER decrypts messages
 * - Server stores only opaque encrypted payload
 * - Only metadata readable (sender, timestamp, IV, nonce)
 * - Client responsible for decryption via user private key
 */

import { PrismaClient } from "@prisma/client";
import { AppError } from "@/middlewares/error";
import { MessagePayload } from "@/types";

const prisma = new PrismaClient();

export class MessageService {
  /**
   * Create encrypted message
   *
   * IMPORTANT: Content must be encrypted BEFORE reaching server.
   * Server only validates structure, CANNOT decrypt.
   */
  static async createMessage(
    senderId: string,
    channelId: string,
    payload: MessagePayload
  ) {
    try {
      // Verify sender is channel member
      const channel = await prisma.channel.findFirst({
        where: {
          id: channelId,
          members: {
            some: {
              id: senderId,
            },
          },
        },
      });

      if (!channel) {
        throw new AppError(
          "CHANNEL_NOT_FOUND",
          "Channel not found or access denied",
          403
        );
      }

      // Verify E2EE requirement
      if (channel.enforceE2EE && !payload.encryptedContent) {
        throw new AppError(
          "E2EE_REQUIRED",
          "This channel requires end-to-end encryption",
          400
        );
      }

      // Create message with opaque encrypted content
      const message = await prisma.message.create({
        data: {
          channelId,
          senderId,
          encryptedContent: payload.encryptedContent,
          encryptionIV: payload.encryptionIV,
          encryptionAlgorithm: payload.encryptionAlgorithm || "AES-256-GCM",
          nonce: payload.nonce,
          authTag: payload.authTag,
          contentType: payload.contentType || "text/plain",
        },
        include: {
          sender: {
            select: {
              id: true,
              username: true,
              email: true,
              publicKey: true,
            },
          },
        },
      });

      return message;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[MessageService] Error creating message:", error);
      throw new AppError(
        "MESSAGE_CREATION_ERROR",
        "Error creating message",
        500
      );
    }
  }

  /**
   * Get channel messages (content remains opaque)
   *
   * Client responsible for local decryption.
   */
  static async getChannelMessages(
    channelId: string,
    userId: string,
    limit: number = 50,
    offset: number = 0
  ) {
    try {
      // Verify channel access
      const channel = await prisma.channel.findFirst({
        where: {
          id: channelId,
          members: {
            some: {
              id: userId,
            },
          },
        },
      });

      if (!channel) {
        throw new AppError(
          "CHANNEL_NOT_FOUND",
          "Channel access denied",
          403
        );
      }

      // Get messages (opaque content)
      const messages = await prisma.message.findMany({
        where: {
          channelId,
          isDeleted: false,
        },
        include: {
          sender: {
            select: {
              id: true,
              username: true,
              email: true,
              publicKey: true,
            },
          },
        },
        orderBy: {
          createdAt: "desc",
        },
        take: limit,
        skip: offset,
      });

      return messages;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[MessageService] Error fetching messages:", error);
      throw new AppError(
        "MESSAGE_FETCH_ERROR",
        "Error fetching messages",
        500
      );
    }
  }

  /**
   * Soft delete message (does not remove physically)
   */
  static async deleteMessage(messageId: string, userId: string) {
    try {
      const message = await prisma.message.findUnique({
        where: { id: messageId },
      });

      if (!message) {
        throw new AppError(
          "MESSAGE_NOT_FOUND",
          "Message not found",
          404
        );
      }

      if (message.senderId !== userId) {
        throw new AppError(
          "UNAUTHORIZED_DELETE",
          "You can only delete your own messages",
          403
        );
      }

      return await prisma.message.update({
        where: { id: messageId },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
        },
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[MessageService] Error deleting message:", error);
      throw new AppError(
        "MESSAGE_DELETE_ERROR",
        "Error deleting message",
        500
      );
    }
  }
}
