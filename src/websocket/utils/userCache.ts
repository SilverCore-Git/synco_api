import { prisma } from "@/lib/prisma";
import { clerkClient } from "@clerk/express";

const userCache = new Map<string, any>();

const getUser = async (userId: string) => {
    
    if (userCache.has(userId)) return userCache.get(userId);

    const dbUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { clerkId: true },
    });
    
    if (!dbUser) return null;

    const user = await clerkClient.users.getUser(dbUser.clerkId);
    const data = {
        id: user.id,
        name: user.username || `${user.firstName} ${user.lastName}`,
        avatarUrl: user.imageUrl,
    };
    
    userCache.set(userId, data);
    return data;

};

export {
    getUser,
    userCache
}