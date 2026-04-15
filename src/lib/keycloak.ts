import KcAdminClient from '@keycloak/keycloak-admin-client';

const KEYCLOAK_ADMIN_CLIENT_SECRET: string = process.env.KEYCLOAK_ADMIN_CLIENT_SECRET || '';

const kcAdminClient = new KcAdminClient({ 
    baseUrl: 'https://auth.silvercore.fr', 
    realmName: 'SilverTeams',
});

kcAdminClient.auth({
    grantType: 'client_credentials',
    clientId: 'silverteams_api',
    clientSecret: KEYCLOAK_ADMIN_CLIENT_SECRET,
});


async function updateUserSettings(userId: string, attributes: any) 
{

    await kcAdminClient.users.update(
        { id: userId },
        { attributes: attributes }
    );

}


export {
    kcAdminClient,
    updateUserSettings  
}