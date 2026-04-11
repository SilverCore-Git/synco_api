import { prisma } from "@/lib/prisma";
import { User } from "@/types/types";
import { clerkClient } from "@clerk/express";


export default async function getUserProfile(clerkId: string) 
{

    const clerkUser = await clerkClient.users.getUser(clerkId);
    const fullName = clerkUser.firstName + ' ' + clerkUser.lastName;
    const username = clerkUser.username;
    const name = username || fullName;
    const email = clerkUser.emailAddresses[0].emailAddress;
    const existingUser = await prisma.user.findUnique({ where: { clerkId } });
    const newStatus = existingUser?.data?.status || 'offline';

    const user = await prisma.user.upsert({
      where: { clerkId },
      update: {
        email: email,
        name: name,
        data: { 
            ...(existingUser?.data as any),
            status: newStatus 
        }
      },
      create: {
        clerkId,
        email: email,
        name: name,
        data: {
          status: 'offline'
        }
      },
    });

    const response: User = {
      id: user.id,
      clerkId: user.clerkId,
      email: user.email,
      name: user.name || name || undefined,
      avatarUrl: user.avatarUrl || clerkUser._raw.profile_image_url || undefined,
      data: { ...user.data, username },
      publicKey: user.publicKey || undefined,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    };

    return response;
}