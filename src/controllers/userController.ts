import { Request, Response } from "express";
import { UserService } from "@/services/userService";
import { CreateUserPayload, UpdateProfilePayload } from "@/utils/validation";
import { AppError } from "@/middlewares/error";


export class UserController 
{

  /**
   * Create or update user profile
   */
  static async createOrUpdateUser(req: Request, res: Response) 
  {
  
    try {
  
      const userId = req.auth?.userId;
      const email = req.user?.email || req.user?.emailAddresses?.[0]?.emailAddress;

      if (!userId || !email) {
        throw new AppError(
          "UNAUTHORIZED",
          "Missing authentication data",
          401
        );
      }

      const payload: CreateUserPayload = req.body;

      const user = await UserService.createOrUpdateUser(userId, email, {
        username: payload.username,
        publicKey: payload.publicKey,
        displayName: payload.displayName,
        avatarUrl: payload.avatarUrl,
      });

      res.status(200).json({
        success: true,
        data: user,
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
          code: "USER_CREATION_ERROR",
          message: "Error creating or updating profile",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }

  /**
   * Get authenticated user profile
   */
  static async getCurrentUser(req: Request, res: Response) 
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
      }

      const user = await UserService.getUserById(userId);

      res.status(200).json({
        success: true,
        data: user,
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
          message: "Error fetching profile",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }

  /**
   * Update user profile
   */
  static async updateProfile(req: Request, res: Response) 
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
      }

      const payload: UpdateProfilePayload = req.body;

      const user = await UserService.updateProfile(userId, payload);

      res.status(200).json({
        success: true,
        data: user,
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
          code: "UPDATE_ERROR",
          message: "Error updating profile",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }

  
  /**
   * Get user public key (for E2EE)
   */
  static async getPublicKey(req: Request, res: Response) 
  {
  
    try {
  
      const { userId } = req.params;

      const user = await UserService.getUserPublicKey(userId);

      res.status(200).json({
        success: true,
        data: user,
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
          message: "Error fetching public key",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }
}
