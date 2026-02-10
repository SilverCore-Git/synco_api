/**
 * Organization service - Manages organizations, members, and configuration
 */

import { PrismaClient } from "@prisma/client";
import { AppError } from "@/middlewares/error";

const prisma = new PrismaClient();

export class OrganizationService {
  /**
   * Create new organization
   */
  static async createOrganization(
    ownerId: string,
    data: {
      name: string;
      slug: string;
      description?: string;
      isPrivate?: boolean;
      enforceE2EE?: boolean;
      dataLocation?: string;
    }
  ) {
    try {
      // Vérifier que le slug est unique
      const existingOrg = await prisma.organization.findUnique({
        where: { slug: data.slug },
      });

      if (existingOrg) {
        throw new AppError(
          "SLUG_ALREADY_EXISTS",
          "Ce slug est déjà utilisé",
          400
        );
      }

      // Create organization with owner
      const organization = await prisma.organization.create({
        data: {
          name: data.name,
          slug: data.slug,
          description: data.description,
          ownerId,
          isPrivate: data.isPrivate ?? true,
          enforceE2EE: data.enforceE2EE ?? true,
          dataLocation: data.dataLocation || "EU",
          members: {
            connect: [{ id: ownerId }],
          },
        },
        include: {
          owner: {
            select: {
              id: true,
              username: true,
              email: true,
            },
          },
          members: {
            select: {
              id: true,
              username: true,
              email: true,
            },
          },
        },
      });

      return organization;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[OrganizationService] Error creating organization:", error);
      throw new AppError(
        "ORG_CREATION_ERROR",
        "Error creating organization",
        500
      );
    }
  }

  /**
   * Get organization by ID
   */
  static async getOrganizationById(id: string) {
    try {
      const organization = await prisma.organization.findUnique({
        where: { id },
        include: {
          owner: {
            select: {
              id: true,
              username: true,
              email: true,
            },
          },
          members: {
            select: {
              id: true,
              username: true,
              email: true,
            },
          },
          channels: {
            select: {
              id: true,
              name: true,
              type: true,
              isPrivate: true,
            },
          },
        },
      });

      if (!organization) {
        throw new AppError(
          "ORG_NOT_FOUND",
          "Organization not found",
          404
        );
      }

      return organization;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[OrganizationService] Error fetching organization:", error);
      throw new AppError(
        "ORG_FETCH_ERROR",
        "Error fetching organization",
        500
      );
    }
  }

  /**
   * Ajoute un membre à une organisation
   */
  static async addMember(organizationId: string, userId: string, isOwner?: boolean) {
    try {
      const organization = await prisma.organization.update({
        where: { id: organizationId },
        data: {
          members: {
            connect: { id: userId },
          },
        },
        include: {
          members: {
            select: {
              id: true,
              username: true,
              email: true,
            },
          },
        },
      });

      return organization;
    } catch (error) {
      console.error("[OrganizationService] Error adding member:", error);
      throw new AppError(
        "MEMBER_ADD_ERROR",
        "Error adding member",
        500
      );
    }
  }

  /**
   * Supprime un membre de l'organisation
   */
  static async removeMember(organizationId: string, userId: string) {
    try {
      // Vérifier que ce n'est pas le dernier membre
      const org = await prisma.organization.findUnique({
        where: { id: organizationId },
        include: { members: true },
      });

      if (org?.members.length === 1) {
        throw new AppError(
          "LAST_MEMBER",
          "Impossible de supprimer le dernier membre",
          400
        );
      }

      const organization = await prisma.organization.update({
        where: { id: organizationId },
        data: {
          members: {
            disconnect: { id: userId },
          },
        },
        include: {
          members: {
            select: {
              id: true,
              username: true,
              email: true,
            },
          },
        },
      });

      return organization;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[OrganizationService] Error removing member:", error);
      throw new AppError(
        "MEMBER_REMOVE_ERROR",
        "Error removing member",
        500
      );
    }
  }
}
