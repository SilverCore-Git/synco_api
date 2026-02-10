/**
 * MIDDLEWARE D'AUTHENTIFICATION CLERK
 * 
 * Ce middleware valide le JWT Clerk et enrichit la requête avec les données utilisateur.
 * Points de sécurité clés :
 * - Valide la signature JWT via Clerk
 * - Vérifie l'expiration du token
 * - Enrichit la requête avec l'ID utilisateur Clerk
 * - Gère les erreurs d'authentification
 */

import { Request, Response, NextFunction } from "express";
import { clerkMiddleware, requireAuth } from "@clerk/express";

// Middleware Clerk - Extrait et valide le JWT
export const clerkAuth = clerkMiddleware();

// Middleware pour exiger l'authentification
export const requireAuthentication = requireAuth();

// Middleware personnalisé pour logging et enrichissement
export const authEnrichment = (req: Request, res: Response, next: NextFunction) => {
  try {
    // À ce stade, Clerk a déjà validé le JWT
    if (req.auth?.userId) {
      // L'userId Clerk est disponible
      // IMPORTANT: Ne pas exposer les données sensibles côté client
      console.log(`[AUTH] Utilisateur authentifié: ${req.auth.userId}`);
    }
    next();
  } catch (error) {
    console.error("[AUTH ERROR]", error);
    return res.status(401).json({
      success: false,
      error: {
        code: "AUTH_FAILED",
        message: "Authentification échouée",
        statusCode: 401,
      },
    });
  }
};

// Middleware pour valider la présence de userId
export const validateUserId = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (!req.auth?.userId) {
    return res.status(401).json({
      success: false,
      error: {
        code: "MISSING_USER_ID",
        message: "Utilisateur non authentifié",
        statusCode: 401,
      },
    });
  }
  next();
};
