import { getAdminClient } from "@/lib/keycloak.js";
import { prisma } from "@/lib/prisma.js";
import { User } from "@/types/types.js";


export default async function getUserProfile(userId: string, p?: { withE2EE?: boolean }) 
{

    const kcAdminClient = await getAdminClient();

    const kcUser: any = await kcAdminClient.users.findOne({ id: userId });

    const firstName = kcUser.firstName || '';
    const lastName = kcUser.lastName || '';
    const fullName = `${firstName} ${lastName}`.trim();
    const username = kcUser.username;
    const name = fullName || username || kcUser.email;
    const email = kcUser.email || '';
    const existingUser = await prisma.user.findUnique({ where: { id: userId } });
    const newStatus = (existingUser?.data as { status?: string })?.status || 'offline';

    const user = await prisma.user.upsert({
      where: {
        id: kcUser.id
      },
      update: {
        email: email,
        name: name,
        pseudo: username,
        data: { 
            ...(existingUser?.data as any),
            status: newStatus 
        }
      },
      create: {
        id: userId,
        email: email,
        name: name,
        pseudo: username,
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
      firstName: firstName || undefined,
      lastName: lastName || undefined,
      pseudo: user.pseudo || undefined,
      avatarUrl: user.avatarUrl || undefined,
      data: { ...user.data as Object, username },
      publicKey: user.publicKey?.trim() || undefined,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,

      keyIv: p?.withE2EE ? user?.keyIv?.trim() || undefined : undefined,
      pinSalt: p?.withE2EE ? user?.pinSalt?.trim() || undefined : undefined,
      encryptedPrivateKey: p?.withE2EE ? user?.encryptedPrivateKey?.trim() || undefined : undefined,

      job: user.job || undefined,
      description: user.description || undefined,
      notificationPreferences: user.notificationPreferences || undefined,

      maxOrgs: user.maxOrgs
    };

    return response;
    
}