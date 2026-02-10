/**
 * CONTRÔLEURS - COUCHE DE PRÉSENTATION
 * 
 * Les contrôleurs délèguent la logique métier aux services.
 */

import { Request, Response } from "express";
import { MessageService } from "@/services/messageService";
import { CreateMessagePayload } from "@/utils/validation";
import { AppError } from "@/middlewares/error";

export class MessageController {
  /**
   * POST /messages
   * Crée un nouveau message chiffré
   */
  static async createMessage(req: Request, res: Response) {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "Utilisateur non authentifié", 401);
      }

      const payload: CreateMessagePayload = req.body;

      const message = await MessageService.createMessage(
        userId,
        payload.channelId,
        {
          encryptedContent: payload.encryptedContent,
          encryptionIV: payload.encryptionIV,
          nonce: payload.nonce,
          authTag: payload.authTag,
          contentType: payload.contentType,
          encryptionAlgorithm: "AES-256-GCM",
        }
      );

      res.status(201).json({
        success: true,
        data: message,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
      }

      res.status(500).json({
        success: false,
        error: {
          code: "MESSAGE_CREATION_ERROR",
          message: "Erreur lors de la création du message",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * GET /channels/:channelId/messages
   * Récupère les messages d'un canal
   */
  static async getChannelMessages(req: Request, res: Response) {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "Utilisateur non authentifié", 401);
      }

      const { channelId } = req.params;
      const limit = parseInt(req.query.limit as string) || 50;
      const offset = parseInt(req.query.offset as string) || 0;

      const messages = await MessageService.getChannelMessages(
        channelId,
        userId,
        limit,
        offset
      );

      res.status(200).json({
        success: true,
        data: messages,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
      }

      res.status(500).json({
        success: false,
        error: {
          code: "FETCH_ERROR",
          message: "Erreur lors de la récupération des messages",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * DELETE /messages/:messageId
   * Supprime un message
   */
  static async deleteMessage(req: Request, res: Response) {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "Utilisateur non authentifié", 401);
      }

      const { messageId } = req.params;

      const deletedMessage = await MessageService.deleteMessage(
        messageId,
        userId
      );

      res.status(200).json({
        success: true,
        data: deletedMessage,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
      }

      res.status(500).json({
        success: false,
        error: {
          code: "DELETE_ERROR",
          message: "Erreur lors de la suppression du message",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }
}
