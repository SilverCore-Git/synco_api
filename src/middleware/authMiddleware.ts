import { Request, Response, NextFunction } from 'express';
import jwt, { JwtHeader, SigningKeyCallback } from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';

declare global {
    namespace Express {
        interface Request {
            user?: any;
        }
    }
}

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


const authMiddleware = (req: Request, res: Response, next: NextFunction) => {

    const authHeader = req.headers?.authorization || req.query.token;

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
            clockTolerance: 10000
        },
        (err, decoded) => {

            if (err) {
                console.error('[AuthMiddleware] Erreur JWT : ', err);
                return res.status(403).json({ error: 'Accès refusé : Token invalide ou expiré' });
            }

            req.user = decoded;
            next();

            return 0;

        }
    );

    return 0;

};

export default authMiddleware;