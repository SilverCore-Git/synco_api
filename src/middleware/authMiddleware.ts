import { Request, Response, NextFunction } from 'express';
import jwt, { JwtHeader, SigningKeyCallback } from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import type { KeycloakJwtPayload } from '@/types/jwt.js';
import { APP_VERSION_HEADER, appTooOldBody, isAppTooOld } from '@/utils/appVersion.js';

const client = jwksClient({
    jwksUri: `${process.env.KEYCLOAK_URL || 'https://auth.silvercore.fr'}/realms/${process.env.KEYCLOAK_REALM || 'master-dev'}/protocol/openid-connect/certs`
});


const getKey = (header: JwtHeader, callback: SigningKeyCallback) => {

    if (!header.kid) {
        return callback(new Error('Token header manquant de "kid"'));
    }

    client.getSigningKey(header.kid, (err: any, key: any) => {

        if (err) {
            callback(err);
        }
        else {
            const signingKey = key?.getPublicKey();
            callback(null, signingKey);
        }

    });

};

/**
 * Validates the decoded JWT payload to ensure it contains
 * the required fields with correct types.
 */
const isValidJwtPayload = (decoded: unknown): decoded is KeycloakJwtPayload => {
    if (!decoded || typeof decoded !== 'object') return false;
    const payload = decoded as Record<string, unknown>;
    return (
        typeof payload.sub === 'string' &&
        payload.sub.length > 0 &&
        typeof payload.iss === 'string' &&
        typeof payload.exp === 'number'
    );
};


// Jamais de token en query string : il finirait dans les logs d'accès et les
// historiques de proxy/navigateur (cf. audit MED-C). Les contenus de
// fichiers, seule raison d'être de cette exception, passent désormais par
// synco_cdn avec un ticket.
const authMiddleware = (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers?.authorization;

    if (!authHeader?.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Missing or invalid authorization header. Token must be provided in the Authorization header as Bearer <token>.' });
    }

    const token = authHeader.split(' ')[1];

    jwt.verify(
        token,
        getKey,
        {
            issuer: `${process.env.KEYCLOAK_URL || 'https://auth.silvercore.fr'}/realms/${process.env.KEYCLOAK_REALM || 'master-dev'}`,
            algorithms: ['RS256'],
            clockTolerance: 30,
            // Without this, any token signed by the realm is accepted regardless
            // of which Keycloak client it was issued for (see audit M4). Opt-in
            // via env var since the exact `aud` value depends on the realm's
            // audience mapper config and must be verified before enforcing.
            ...(process.env.KEYCLOAK_CLIENT_ID ? { audience: process.env.KEYCLOAK_CLIENT_ID } : {})
        },
        (err, decoded) => {

            if (err) {
                console.error('[AuthMiddleware] Erreur JWT : ', err);
                return res.status(403).json({ error: 'Accès refusé : Token invalide ou expiré' });
            }

            if (!isValidJwtPayload(decoded)) {
                console.error('[AuthMiddleware] JWT payload invalide — champs requis manquants');
                return res.status(403).json({ error: 'Accès refusé : Token invalide' });
            }

            // Version de l'app exigée (D59) : ici, seul passage commun à toutes les routes à jeton d'utilisateur.
            if (isAppTooOld(req.headers[APP_VERSION_HEADER])) {
                return res.status(426).json(appTooOldBody());
            }

            req.user = decoded;
            next();

            return 0;

        }
    );

    return 0;

};

export default authMiddleware;