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


async function updateUserSettings(userId: string, attributes: Record<string, string | string[]>)
{
    const client = await getAdminClient();
    const user = await client.users.findOne({ id: userId });

    if (!user) throw new Error("Utilisateur non trouvé");

    // Ne fusionner QUE les attributs : réétaler `...user` renvoyait à Keycloak
    // la représentation complète relue juste avant (enabled, emailVerified,
    // requiredActions, groups...), au risque d'écraser une modification
    // concurrente et d'élargir inutilement la surface d'écriture (audit P12).
    await client.users.update(
        { id: userId },
        { 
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

// Vérifie un mot de passe en tentant un grant "password" (Resource Owner
// Password Credentials) directement auprès de Keycloak, sans jamais faire
// transiter le mot de passe par un stockage ou un log côté synco_api.
//
// Utilise volontairement `KEYCLOAK_PUBLIC_CLIENT_ID`, une variable dédiée et
// distincte de `KEYCLOAK_CLIENT_ID` (celle-ci active en plus la vérification
// du claim `aud` sur CHAQUE requête authentifiée — cf. authMiddleware.ts —
// et une valeur incorrecte y "locke" tous les utilisateurs). Ce découplage
// évite qu'activer le changement de mot de passe n'active par effet de bord
// une vérification d'audience non testée en production.
//
// Nécessite que ce client ait "Direct Access Grants" activé côté Keycloak —
// sinon Keycloak répond `unauthorized_client`/`invalid_client` pour TOUT le
// monde, ce qu'on distingue explicitement d'un simple mauvais mot de passe
// (`invalid_grant`) pour ne pas afficher "mot de passe incorrect" à tous les
// utilisateurs à cause d'une mauvaise configuration.
async function verifyUserPassword(username: string, password: string): Promise<boolean>
{
    const url = `${process.env.KEYCLOAK_URL || 'http://localhost:8080/auth'}/realms/${process.env.KEYCLOAK_REALM || 'master-dev'}/protocol/openid-connect/token`;

    const body = new URLSearchParams({
        grant_type: 'password',
        client_id: process.env.KEYCLOAK_PUBLIC_CLIENT_ID || '',
        username,
        password,
    });

    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
    });

    if (response.ok) return true;

    const errorBody: any = await response.json().catch(() => ({}));
    if (errorBody.error === 'invalid_grant') return false;

    throw new Error(`Grant "password" Keycloak indisponible (client mal configuré ?) : ${errorBody.error || response.status}`);
}

export {
    updateUserSettings,
    getAdminClient,
    verifyUserPassword
}