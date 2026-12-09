/**
 * Validated JWT payload structure from Keycloak.
 * This replaces the unsafe `any` typing on req.user!.
 */
export interface KeycloakJwtPayload {
    /** Keycloak user ID (subject) */
    sub: string;
    /** Token issuer URL */
    iss: string;
    /** Token expiration (Unix timestamp) */
    exp: number;
    /** Token issued-at (Unix timestamp) */
    iat: number;
    /** Dernière authentification interactive (Unix, secondes) ; absent si le realm ne l'émet pas. */
    auth_time?: number;
    /** Audience */
    aud?: string | string[];
    /** Keycloak email */
    email?: string;
    /** Keycloak preferred username */
    preferred_username?: string;
    /** Keycloak realm access roles */
    realm_access?: {
        roles: string[];
    };
}

declare global {
    namespace Express {
        interface Request {
            user?: KeycloakJwtPayload;
        }
    }
}
