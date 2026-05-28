import type { User, UserStatus } from "@/types/types.js";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

export class useStatus 
{

    static async getStatus(user: User | { id: string }): Promise<UserStatus> 
    {

        const currentUser = await prisma.user.findUnique({
            where: { id: user.id },
            select: { data: true }
        });

        if (!currentUser) return 'offline';

        if (!currentUser.data || !(currentUser.data as any).status)
        {
            return 'offline';
        }
        return (currentUser.data as any).status as UserStatus;

    }

    static async setStatus(userId: string, status: UserStatus): Promise<User> 
    {
        
        const currentUser = await prisma.user.findUnique({
            where: { id: userId },
            select: { data: true }
        });

        const currentData = (currentUser?.data as object) || {};

        const updatedUser = await prisma.user.update({
            where: { id: userId },
            data: {
                data: {
                    ...currentData,
                    status: status
                }
            }
        });

        return updatedUser as unknown as User;

    }

    static async isActive(userId: string): Promise<boolean> 
    {

        const user = await prisma.user.findUnique({
            where: { id: userId }
        });
        
        if (!user) return false;
        const status = await this.getStatus(user as unknown as User);
        return status === 'online' || status === 'dnd';

    }

    static async setAllOffline(userIds: string[]) 
    {

        return await prisma.$transaction(
            userIds.map(id => 
                prisma.user.update({
                    where: { id },
                    data: { data: { status: 'offline' } }
                })
            )
        );

    }

}

export default useStatus;