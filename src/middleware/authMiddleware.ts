import { Request, Response, NextFunction } from 'express';
import jwt, { JwtHeader, SigningKeyCallback } from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import type { KeycloakJwtPayload } from '@/types/jwt.js';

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


const ONLYOFFICE_CALLBACK_PATH = /^\/onlyoffice-callback\/[^/]+$/;

// Le token en query string n'est accepté que pour les routes qui ne peuvent pas
// poser de header (ex. `<img src>`/`<a href>` pointant vers un fichier CDN).
// Partout ailleurs le token en clair dans l'URL finit dans les logs d'accès et
// les historiques de proxy/navigateur (cf. audit MED-C).
const QUERY_TOKEN_ALLOWED_PATH = /^\/download\//;

const authMiddleware = (req: Request, res: Response, next: NextFunction) => {
    // Les callbacks d'OnlyOffice utilisent leur propre signature JWT (via synco_secret_key), on skip Keycloak
    if (ONLYOFFICE_CALLBACK_PATH.test(req.path)) {
        return next();
    }

    let authHeader = req.headers?.authorization;
    if (QUERY_TOKEN_ALLOWED_PATH.test(req.path)) {
        if (req.query.kc_token) {
            authHeader = Array.isArray(req.query.kc_token) ? req.query.kc_token[0] as string : req.query.kc_token as string;
        } else if (req.query.token) {
            const t = Array.isArray(req.query.token) ? req.query.token[0] as string : req.query.token as string;
            if (t.startsWith('Bearer ')) {
                authHeader = t;
            }
        }
    }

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

            req.user = decoded;
            next();

            return 0;

        }
    );

    return 0;

};

export default authMiddleware;