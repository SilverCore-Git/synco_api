import { getAdminClient } from "@/lib/keycloak";
import { prisma } from "@/lib/prisma";
import { User } from "@/types/types";


export default async function getUserProfile(userId: string, p?: { withE2EE?: boolean }) 
{

    const kcAdminClient = await getAdminClient();

    const kcUser = await kcAdminClient.users.findOne({ id: userId });

    const fullName = `${kcUser.firstName || ''} ${kcUser.lastName || ''}`.trim();
    const username = kcUser.username;
    const name = username || fullName || kcUser.email;
    const email = kcUser.email || '';
    const existingUser = await prisma.user.findUnique({ where: { id: userId } });
    const newStatus = existingUser?.data?.status || 'offline';

    const user = await prisma.user.upsert({
      where: {
        id: kcUser.id
      },
      update: {
        email: email,
        name: name,
        data: { 
            ...(existingUser?.data as any),
            status: newStatus 
        }
      },
      create: {
        id: userId,
        email: email,
        name: name,
        avatarUrl: "",
        data: {
          status: 'offline'
        }
      },
    });

    const response: User = {
      id: user.id,
      email: user.email,
      name: user.name || name || undefined,
      avatarUrl: user.avatarUrl || undefined,
      data: { ...user.data, username },
      publicKey: user.publicKey || undefined,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,

      keyIv: p?.withE2EE ? user?.keyIv : undefined,
      pinSalt: p?.withE2EE ? user?.pinSalt : undefined,
      encryptedPrivateKey: p?.withE2EE ? user?.encryptedPrivateKey : undefined

    };

    return response;
    
}