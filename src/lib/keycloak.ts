import KcAdminClient from '@keycloak/keycloak-admin-client';

const KEYCLOAK_ADMIN_CLIENT_SECRET: string = process.env.KEYCLOAK_ADMIN_CLIENT_SECRET || '';

const kcAdminClient = new KcAdminClient({ 
    baseUrl: process.env.KEYCLOAK_URL || 'http://localhost:8080/auth', 
    realmName: process.env.KEYCLOAK_REALM || 'master-dev',
});

kcAdminClient.auth({
    grantType: 'client_credentials',
    clientId: process.env.KEYCLOAK_ADMIN_CLIENT_ID!,
    clientSecret: KEYCLOAK_ADMIN_CLIENT_SECRET,
});


async function updateUserSettings(userId: string, attributes: any)
{
    const client = await getAdminClient();
    const user = await client.users.findOne({ id: userId });

    if (!user) throw new Error("Utilisateur non trouvé");

    await client.users.update(
        { id: userId },
        { 
            ...user,
            attributes: {
                ...user.attributes,
                ...attributes
            }
        }
    );
    
}

async function getAdminClient()
{
    await kcAdminClient.auth({
        grantType: 'client_credentials',
        clientId: process.env.KEYCLOAK_ADMIN_CLIENT_ID!,
        clientSecret: KEYCLOAK_ADMIN_CLIENT_SECRET,
    });
    return kcAdminClient;
}

export {
    updateUserSettings,
    getAdminClient
}