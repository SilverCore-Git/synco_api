import { getAdminClient } from "@/lib/keycloak.js";
import { prisma } from "@/lib/prisma.js";
import { User } from "@/types/types.js";
import { parseStoredProfile } from "@/utils/userProfile.js";


// `withProfile` : profil pro complet, portées par org comprises — réservé
// au propriétaire. Les autres appelants (salons, appels, GET /users/:id)
// n'ont que `job`, le poste principal visible partout, et composent au
// besoin une projection par org (cf. utils/userProfile.ts).
export default async function getUserProfile(userId: string, p?: { withE2EE?: boolean; withProfile?: boolean }) 
{

    const kcAdminClient = await getAdminClient();

    const kcUser: any = await kcAdminClient.users.findOne({ id: userId });
    // Un identifiant inconnu de Keycloak levait une TypeError (500), un oracle
    // d'existence de compte (audit QA16).
    if (!kcUser) return null;

    const firstName = kcUser.firstName || '';
    const lastName = kcUser.lastName || '';
    const fullName = `${firstName} ${lastName}`.trim();
    const username = kcUser.username;
    const email = kcUser.email || '';
    // Le realm a `username == email` (registrationEmailAsUsername) : ne
    // jamais exposer `username` comme pseudo public tant qu'il vaut l'e-mail,
    // sous peine de le renvoyer à des tiers hors organisation via `pseudo`
    // (audit QA16, contourne HIGH-B).
    const safeUsername = username && username.toLowerCase() !== email.toLowerCase() ? username : null;
    const name = fullName || safeUsername || kcUser.email;
    const existingUser = await prisma.user.findUnique({ where: { id: userId } });
    const newStatus = (existingUser?.data as { status?: string })?.status || 'offline';

    const user = await prisma.user.upsert({
      where: {
        id: kcUser.id
      },
      update: {
        email: email,
        name: name,
        pseudo: safeUsername ?? existingUser?.pseudo ?? null,
        data: {
            ...(existingUser?.data as any),
            status: newStatus
        }
      },
      create: {
        id: userId,
        email: email,
        name: name,
        pseudo: safeUsername,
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
      publicSignKey: user.publicSignKey?.trim() || undefined, // FC4 §2
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,

      keyIv: p?.withE2EE ? user?.keyIv?.trim() || undefined : undefined,
      pinSalt: p?.withE2EE ? user?.pinSalt?.trim() || undefined : undefined,
      encryptedPrivateKey: p?.withE2EE ? user?.encryptedPrivateKey?.trim() || undefined : undefined,
      // FC4 §2 : même statut que les trois champs ci-dessus — jamais servis
      // à quelqu'un d'autre que leur propriétaire.
      signKeyIv: p?.withE2EE ? user?.signKeyIv?.trim() || undefined : undefined,
      encryptedSignPrivateKey: p?.withE2EE ? user?.encryptedSignPrivateKey?.trim() || undefined : undefined,

      job: user.job || undefined,
      profile: p?.withProfile ? parseStoredProfile(user.profile, user.job) : undefined,
      description: user.description || undefined,
      notificationPreferences: user.notificationPreferences || undefined,

      maxOrgs: user.maxOrgs
    };

    return response;
    
}