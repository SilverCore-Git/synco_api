import KcAdminClient from '@keycloak/keycloak-admin-client';

const KEYCLOAK_ADMIN_CLIENT_SECRET: string = process.env.KEYCLOAK_ADMIN_CLIENT_SECRET || '';

const kcAdminClient = new KcAdminClient({ 
    baseUrl: 'https://auth.silvercore.fr', 
    realmName: 'silverteams_api',
});


async function updateUserSettings(userId: string, attributes: any) 
{

    await kcAdminClient.auth({
        grantType: 'client_credentials',
        clientId: 'backend-admin-client',
        clientSecret: KEYCLOAK_ADMIN_CLIENT_SECRET,
    });

    await kcAdminClient.users.update(
        { id: userId },
        { attributes: attributes }
    );

}


export {
    kcAdminClient,
    updateUserSettings  
}