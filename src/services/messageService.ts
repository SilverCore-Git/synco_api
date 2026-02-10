/**
 * SERVICE DE MESSAGERIE - E2EE COMPLÈTE
 * 
 * POLITIQUE DE SÉCURITÉ STRICTE:
 * - Le serveur NE JAMAIS déchiffre les messages
 * - Le serveur stocke uniquement le payload chiffré opaque
 * - Seules les métadonnées (sender, timestamp, IV, nonce) sont lisibles
 * - Les clients sont responsables du déchiffrement via la clé privée de l'utilisateur
 */

import { PrismaClient } from "@prisma/client";
import { AppError } from "@/middlewares/error";
import { MessagePayload } from "@/types";

const prisma = new PrismaClient();

export class MessageService {
  /**
   * Crée un nouveau message avec contenu chiffré
   * 
   * IMPORTANT: Le contenu doit être chiffré AVANT d'arriver au serveur.
   * Le serveur valide uniquement la structure mais NE PEUT PAS déchiffrer.
   */
  static async createMessage(
    senderId: string,
    channelId: string,
    payload: MessagePayload
  ) {
    try {
      // Vérifier que l'expéditeur est bien membre du canal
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
          "Canal non trouvé ou accès refusé",
          403
        );
      }

      // Vérifier que le canal a E2EE activé
      if (channel.enforceE2EE && !payload.encryptedContent) {
        throw new AppError(
          "E2EE_REQUIRED",
          "Ce canal requiert le chiffrement bout-à-bout",
          400
        );
      }

      // Créer le message avec contenu opaque chiffré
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
        "Erreur lors de la création du message",
        500
      );
    }
  }

  /**
   * Récupère les messages d'un canal (contenu chiffré opaque)
   * 
   * Le client est responsable du déchiffrement côté local.
   */
  static async getChannelMessages(
    channelId: string,
    userId: string,
    limit: number = 50,
    offset: number = 0
  ) {
    try {
      // Vérifier l'accès au canal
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
          "Accès au canal refusé",
          403
        );
      }

      // Récupérer les messages (contenu opaque)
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
        "Erreur lors de la récupération des messages",
        500
      );
    }
  }

  /**
   * Supprime logiquement un message (ne le supprime pas physiquement)
   */
  static async deleteMessage(messageId: string, userId: string) {
    try {
      const message = await prisma.message.findUnique({
        where: { id: messageId },
      });

      if (!message) {
        throw new AppError(
          "MESSAGE_NOT_FOUND",
          "Message non trouvé",
          404
        );
      }

      if (message.senderId !== userId) {
        throw new AppError(
          "UNAUTHORIZED_DELETE",
          "Vous ne pouvez supprimer que vos propres messages",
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
        "Erreur lors de la suppression du message",
        500
      );
    }
  }
}
