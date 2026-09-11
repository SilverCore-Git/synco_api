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


// Les callbacks d'OnlyOffice utilisent leur propre signature JWT (vérifiée dans
// cdnRoutes.ts), on skip Keycloak — mais uniquement pour cette route exacte,
// jamais par simple sous-chaîne (cf. audit CRIT-D : un `.includes()` bypasserait
// silencieusement Keycloak sur toute route dont le chemin contiendrait ce texte).
const ONLYOFFICE_CALLBACK_PATH = /^\/onlyoffice-callback\/[^/]+$/;

const authMiddleware = (req: Request, res: Response, next: NextFunction) => {
    if (ONLYOFFICE_CALLBACK_PATH.test(req.path)) {
        return next();
    }

    let authHeader = req.headers?.authorization;
    if (req.query.kc_token) {
        authHeader = Array.isArray(req.query.kc_token) ? req.query.kc_token[0] as string : req.query.kc_token as string;
    } else if (req.query.token) {
        const t = Array.isArray(req.query.token) ? req.query.token[0] as string : req.query.token as string;
        if (t.startsWith('Bearer ')) {
            authHeader = t;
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
            clockTolerance: 30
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