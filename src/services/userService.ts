/**
 * User service - Manages profiles, public keys, and user data
 */

import { PrismaClient } from "@prisma/client";
import { AppError } from "@/middlewares/error";

const prisma = new PrismaClient();

export class UserService {
  /**
   * Create or update user profile (intégration Clerk)
   */
  static async createOrUpdateUser(
    clerkId: string,
    email: string,
    data: {
      username: string;
      publicKey: string;
      displayName?: string;
      avatarUrl?: string;
    }
  ) {
    try {
      // Vérifier l'unicité du username
      const existingUser = await prisma.user.findUnique({
        where: { username: data.username },
      });

      if (existingUser && existingUser.id !== clerkId) {
        throw new AppError(
          "USERNAME_TAKEN",
          "Ce nom d'utilisateur est déjà pris",
          400
        );
      }

      // Create or update user
      const user = await prisma.user.upsert({
        where: { id: clerkId },
        create: {
          id: clerkId,
          email,
          username: data.username,
          publicKey: data.publicKey,
          displayName: data.displayName,
          avatarUrl: data.avatarUrl,
        },
        update: {
          username: data.username,
          publicKey: data.publicKey,
          displayName: data.displayName,
          avatarUrl: data.avatarUrl,
        },
      });

      return user;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[UserService] Error creating/updating user:", error);
      throw new AppError(
        "USER_OPERATION_ERROR",
        "Error creating or updating user",
        500
      );
    }
  }

  /**
   * Get user by ID Clerk
   */
  static async getUserById(clerkId: string) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: clerkId },
        select: {
          id: true,
          email: true,
          username: true,
          publicKey: true, // Publique, peut être envoyé
          displayName: true,
          avatarUrl: true,
          isVerified: true,
          isBlocked: true,
          createdAt: true,
        },
      });

      if (!user) {
        throw new AppError(
          "USER_NOT_FOUND",
          "User not found",
          404
        );
      }

      return user;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[UserService] Error fetching user:", error);
      throw new AppError(
        "USER_FETCH_ERROR",
        "Error fetching user",
        500
      );
    }
  }

  /**
   * Get user public key (pour E2EE)
   */
  static async getUserPublicKey(userId: string) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          username: true,
          publicKey: true,
        },
      });

      if (!user) {
        throw new AppError(
          "USER_NOT_FOUND",
          "User not found",
          404
        );
      }

      return user;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[UserService] Error fetching public key:", error);
      throw new AppError(
        "PUBLIC_KEY_FETCH_ERROR",
        "Error fetching public key",
        500
      );
    }
  }

  /**
   * Met à jour le profil utilisateur
   */
  static async updateProfile(
    userId: string,
    data: {
      displayName?: string;
      avatarUrl?: string;
      statusMessage?: string;
    }
  ) {
    try {
      const user = await prisma.user.update({
        where: { id: userId },
        data: {
          displayName: data.displayName,
          avatarUrl: data.avatarUrl,
          statusMessage: data.statusMessage,
        },
      });

      return user;
    } catch (error) {
      console.error("[UserService] Error updating profile:", error);
      throw new AppError(
        "PROFILE_UPDATE_ERROR",
        "Error updating profile",
        500
      );
    }
  }
}
