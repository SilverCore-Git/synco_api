/**
 * SERVICE DE CANAL
 * 
 * Gère la création, modification et suppression des canaux.
 */

import { PrismaClient, ChannelType } from "@prisma/client";
import { AppError } from "@/middlewares/error";

const prisma = new PrismaClient();

export class ChannelService {
  /**
   * Crée un nouveau canal dans une organisation
   */
  static async createChannel(
    organizationId: string,
    createdByUserId: string,
    data: {
      name: string;
      description?: string;
      type: ChannelType;
      isPrivate?: boolean;
      enforceE2EE?: boolean;
    }
  ) {
    try {
      // Vérifier que l'utilisateur est membre de l'organisation
      const org = await prisma.organization.findFirst({
        where: {
          id: organizationId,
          members: {
            some: {
              id: createdByUserId,
            },
          },
        },
      });

      if (!org) {
        throw new AppError(
          "ORG_NOT_FOUND",
          "Organisation non trouvée ou accès refusé",
          403
        );
      }

      // Créer le canal
      const channel = await prisma.channel.create({
        data: {
          organizationId,
          createdByUserId,
          name: data.name,
          description: data.description,
          type: data.type,
          isPrivate: data.isPrivate ?? false,
          enforceE2EE: data.enforceE2EE ?? true,
          members: {
            connect: [{ id: createdByUserId }],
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

      return channel;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[ChannelService] Error creating channel:", error);
      throw new AppError(
        "CHANNEL_CREATION_ERROR",
        "Erreur lors de la création du canal",
        500
      );
    }
  }

  /**
   * Récupère un canal par ID
   */
  static async getChannelById(channelId: string, userId: string) {
    try {
      const channel = await prisma.channel.findFirst({
        where: {
          id: channelId,
          members: {
            some: {
              id: userId,
            },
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
          organization: {
            select: {
              id: true,
              name: true,
              slug: true,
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

      return channel;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[ChannelService] Error fetching channel:", error);
      throw new AppError(
        "CHANNEL_FETCH_ERROR",
        "Erreur lors de la récupération du canal",
        500
      );
    }
  }

  /**
   * Récupère tous les canaux d'une organisation
   */
  static async getOrganizationChannels(organizationId: string, userId: string) {
    try {
      const channels = await prisma.channel.findMany({
        where: {
          organizationId,
          OR: [
            { isPrivate: false },
            {
              members: {
                some: {
                  id: userId,
                },
              },
            },
          ],
        },
        include: {
          members: {
            select: {
              id: true,
              username: true,
            },
          },
        },
        orderBy: {
          createdAt: "asc",
        },
      });

      return channels;
    } catch (error) {
      console.error("[ChannelService] Error fetching organization channels:", error);
      throw new AppError(
        "CHANNELS_FETCH_ERROR",
        "Erreur lors de la récupération des canaux",
        500
      );
    }
  }

  /**
   * Ajoute un membre au canal
   */
  static async addMemberToChannel(
    channelId: string,
    userId: string,
    requesterUserId: string
  ) {
    try {
      // Vérifier que le demandeur est membre du canal
      const channel = await prisma.channel.findFirst({
        where: {
          id: channelId,
          members: {
            some: {
              id: requesterUserId,
            },
          },
        },
      });

      if (!channel) {
        throw new AppError(
          "CHANNEL_NOT_FOUND",
          "Accès refusé au canal",
          403
        );
      }

      // Ajouter le membre
      const updatedChannel = await prisma.channel.update({
        where: { id: channelId },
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
            },
          },
        },
      });

      return updatedChannel;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[ChannelService] Error adding member:", error);
      throw new AppError(
        "MEMBER_ADD_ERROR",
        "Erreur lors de l'ajout du membre au canal",
        500
      );
    }
  }

  /**
   * Supprime un membre du canal
   */
  static async removeMemberFromChannel(
    channelId: string,
    userId: string,
    requesterUserId: string
  ) {
    try {
      // Vérifier les permissions du demandeur
      const channel = await prisma.channel.findFirst({
        where: {
          id: channelId,
          members: {
            some: {
              id: requesterUserId,
            },
          },
        },
      });

      if (!channel) {
        throw new AppError(
          "CHANNEL_NOT_FOUND",
          "Accès refusé au canal",
          403
        );
      }

      // Supprimer le membre
      const updatedChannel = await prisma.channel.update({
        where: { id: channelId },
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
            },
          },
        },
      });

      return updatedChannel;
    } catch (error) {
      if (error instanceof AppError) throw error;
      
      console.error("[ChannelService] Error removing member:", error);
      throw new AppError(
        "MEMBER_REMOVE_ERROR",
        "Erreur lors de la suppression du membre du canal",
        500
      );
    }
  }
}
