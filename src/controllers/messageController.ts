import { Request, Response } from "express";
import { MessageService } from "@/services/messageService";
import { CreateMessagePayload } from "@/utils/validation";
import { AppError } from "@/middlewares/error";


export class MessageController 
{

  /**
   * Create encrypted message
   */
  static async createMessage(req: Request, res: Response) 
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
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
          channelId: payload.channelId,
        }
      );

      res.status(201).json({
        success: true,
        data: message,
        timestamp: new Date().toISOString(),
      });

    } 
    catch (error) 
    {
    
      if (error instanceof AppError) 
      {
        res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      res.status(500).json({
        success: false,
        error: {
          code: "MESSAGE_CREATION_ERROR",
          message: "Error creating message",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }

  /**
   * Get channel messages (encrypted content remains opaque)
   */
  static async getChannelMessages(req: Request, res: Response) 
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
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

    } 
    catch (error) 
    {
    
      if (error instanceof AppError) 
      {
        res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      res.status(500).json({
        success: false,
        error: {
          code: "FETCH_ERROR",
          message: "Error fetching messages",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }

  /**
   * Delete message (soft delete)
   */
  static async deleteMessage(req: Request, res: Response) 
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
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

    } 
    catch (error) 
    {
    
      if (error instanceof AppError) 
      {
        res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      res.status(500).json({
        success: false,
        error: {
          code: "DELETE_ERROR",
          message: "Error deleting message",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }
  
}
