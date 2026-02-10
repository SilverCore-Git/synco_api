import { PrismaClient, ChannelType } from "@prisma/client";
import { AppError } from "@/middlewares/error";

const prisma = new PrismaClient();

export class ChannelService
{

  static async checkAccess(channelId: string, userId: string): Promise<boolean>
  {
  
    try {

      // search an channel with this id where the user is a member
      const channel = await prisma.channel.findFirst({
        where: {
          id: channelId,
          members: { some: { id: userId } },
        },
        select: { id: true },
      });
      
      return !!channel;
    
    } 
    catch (error) {
      return false;
    }

  }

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
  )
  {

    try {

      // Verify if organization exusts and user is member 
      const org = await prisma.organization.findFirst({
        where: {
          id: organizationId,
          members: { some: { id: createdByUserId } },
        },
      });

      if (!org) throw new AppError("ORG_NOT_FOUND", "Organization not found", 403);

      return await prisma.channel.create({
        data: {
          organizationId,
          createdByUserId,
          name: data.name,
          description: data.description,
          type: data.type,
          isPrivate: data.isPrivate ?? false,
          enforceE2EE: data.enforceE2EE ?? true,
          members: { connect: [{ id: createdByUserId }] },
        },
        include: {
          members: { select: { id: true, username: true, email: true } },
        },
      });

    }
    catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("CHANNEL_CREATION_ERROR", "Error creating channel", 500);
    }

  }

  static async getChannelById(channelId: string, userId: string)
  {
  
    try {
  
      const channel = await prisma.channel.findFirst({
        where: {
          id: channelId,
          members: { some: { id: userId } },
        },
        include: {
          members: { select: { id: true, username: true, email: true, publicKey: true } },
          organization: { select: { id: true, name: true, slug: true } },
        },
      });

      if (!channel) throw new AppError("CHANNEL_NOT_FOUND", "Access denied", 403);
      return channel;

    } 
    catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("CHANNEL_FETCH_ERROR", "Error fetching channel", 500);
    }
  
  }

  static async getOrganizationChannels(organizationId: string, userId: string)
  {
  
    try {
  
      return await prisma.channel.findMany({
        where: {
          organizationId,
          OR: [
            { isPrivate: false },
            { members: { some: { id: userId } } },
          ],
        },
        include: {
          members: { select: { id: true, username: true } },
        },
        orderBy: { createdAt: "asc" },
      });

    }
    catch (error) {
      throw new AppError("CHANNELS_FETCH_ERROR", "Error fetching channels", 500);
    }

  }

  static async addMemberToChannel(channelId: string, userId: string, requesterUserId: string)
  {
  
    try {
  
      const hasAccess = await this.checkAccess(channelId, requesterUserId);
      if (!hasAccess) throw new AppError("CHANNEL_NOT_FOUND", "Access denied", 403);

      return await prisma.channel.update({
        where: { id: channelId },
        data: { members: { connect: { id: userId } } },
        include: { members: { select: { id: true, username: true } } },
      });
  
    }
    catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("MEMBER_ADD_ERROR", "Error adding member", 500);
    }
  
  }

  static async removeMemberFromChannel(channelId: string, userId: string, requesterUserId: string)
  {
  
    try {
  
      const hasAccess = await this.checkAccess(channelId, requesterUserId);
      if (!hasAccess) throw new AppError("CHANNEL_NOT_FOUND", "Access denied", 403);

      return await prisma.channel.update({
        where: { id: channelId },
        data: { members: { disconnect: { id: userId } } },
        include: { members: { select: { id: true, username: true } } },
      });
  
    }
    catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("MEMBER_REMOVE_ERROR", "Error removing member", 500);
    }
  
  }

}