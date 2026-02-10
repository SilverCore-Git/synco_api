/**
 * CONTRÔLEURS D'UTILISATEUR
 */

import { Request, Response } from "express";
import { UserService } from "@/services/userService";
import { CreateUserPayload, UpdateProfilePayload } from "@/utils/validation";
import { AppError } from "@/middlewares/error";

export class UserController {
  /**
   * POST /users
   * Crée ou met à jour un profil utilisateur
   */
  static async createOrUpdateUser(req: Request, res: Response) {
    try {
      const userId = req.auth?.userId;
      const email = req.user?.email || req.user?.emailAddresses?.[0]?.emailAddress;

      if (!userId || !email) {
        throw new AppError(
          "UNAUTHORIZED",
          "Données d'authentification manquantes",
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
          code: "USER_CREATION_ERROR",
          message: "Erreur lors de la création/mise à jour du profil",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * GET /users/me
   * Récupère le profil de l'utilisateur authentifié
   */
  static async getCurrentUser(req: Request, res: Response) {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "Utilisateur non authentifié", 401);
      }

      const user = await UserService.getUserById(userId);

      res.status(200).json({
        success: true,
        data: user,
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
          message: "Erreur lors de la récupération du profil",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * PATCH /users/me
   * Met à jour le profil de l'utilisateur
   */
  static async updateProfile(req: Request, res: Response) {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "Utilisateur non authentifié", 401);
      }

      const payload: UpdateProfilePayload = req.body;

      const user = await UserService.updateProfile(userId, payload);

      res.status(200).json({
        success: true,
        data: user,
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
          code: "UPDATE_ERROR",
          message: "Erreur lors de la mise à jour du profil",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * GET /users/:userId/public-key
   * Récupère la clé publique d'un utilisateur (pour E2EE)
   */
  static async getPublicKey(req: Request, res: Response) {
    try {
      const { userId } = req.params;

      const user = await UserService.getUserPublicKey(userId);

      res.status(200).json({
        success: true,
        data: user,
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
          message: "Erreur lors de la récupération de la clé publique",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }
}
