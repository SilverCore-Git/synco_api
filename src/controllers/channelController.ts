import { Request, Response } from "express";
import { ChannelService } from "@/services/channelService";
import { CreateChannelPayload, AddChannelMemberPayload } from "@/utils/validation";
import { AppError } from "@/middlewares/error";


export class ChannelController
{

  /**
   * POST /channels
   * Create new channel
   */
  static async createChannel(req: Request, res: Response)
  {

    try {
    
      const userId = req.auth?.userId;
      if (!userId)
      {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
      }

      const payload: CreateChannelPayload = req.body;

      const channel = await ChannelService.createChannel(
        payload.organizationId,
        userId,
        {
          name: payload.name,
          description: payload.description,
          type: payload.type,
          isPrivate: payload.isPrivate,
          enforceE2EE: payload.enforceE2EE,
        }
      );

      res.status(201).json({
        success: true,
        data: channel,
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
          code: "CHANNEL_CREATION_ERROR",
          message: "Error creating channel",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }

  /**
   * GET /channels/:channelId
   * Get channel details
   */
  static async getChannel(req: Request, res: Response) 
  {

    try {
    
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
      }

      const { channelId } = req.params;

      const channel = await ChannelService.getChannelById(channelId, userId);

      res.status(200).json({
        success: true,
        data: channel,
        timestamp: new Date().toISOString(),
      });

    } 
    catch (error) 
    {

      if (error instanceof AppError) {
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
          message: "Error fetching channel",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }

  /**
   * GET /organizations/:organizationId/channels
   * Get all organization channels
   */
  static async getOrganizationChannels(req: Request, res: Response)
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
      }

      const { organizationId } = req.params;

      const channels = await ChannelService.getOrganizationChannels(
        organizationId,
        userId
      );

      res.status(200).json({
        success: true,
        data: channels,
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
          message: "Error fetching channels",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
      
    }
  }

  /**
   * POST /channels/:channelId/members
   * Ajoute un membre au canal
   */
  static async addMember(req: Request, res: Response)
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
      }

      const { channelId } = req.params;
      const payload: AddChannelMemberPayload = req.body;

      const channel = await ChannelService.addMemberToChannel(
        channelId,
        payload.userId,
        userId
      );

      res.status(200).json({
        success: true,
        data: channel,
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
          code: "MEMBER_ADD_ERROR",
          message: "Error adding member",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
      
    }
  }

  /**
   * DELETE /channels/:channelId/members/:userId
   * Supprime un membre du canal
   */
  static async removeMember(req: Request, res: Response)
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
      }

      const { channelId, userId: memberUserId } = req.params;

      const channel = await ChannelService.removeMemberFromChannel(
        channelId,
        memberUserId,
        userId
      );

      res.status(200).json({
        success: true,
        data: channel,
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
          code: "MEMBER_REMOVE_ERROR",
          message: "Error removing member",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
      
    }

  }
  
}
