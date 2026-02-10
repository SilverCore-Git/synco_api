/**
 * Clerk authentication middleware
 * - Validates JWT signature via Clerk
 * - Verifies token expiration
 * - Enriches request with authenticated userId
 */

import { Request, Response, NextFunction } from "express";
import { clerkMiddleware, requireAuth } from "@clerk/express";

// Middleware Clerk - Extrait et valide le JWT
export const clerkAuth = clerkMiddleware();

// Middleware pour exiger l'authentification
export const requireAuthentication = requireAuth();

// Middleware for authentication enrichment
export const authEnrichment = (req: Request, res: Response, next: NextFunction) => {
  try {
    if (req.auth?.userId) {
      console.log(`[AUTH] Authenticated user: ${req.auth.userId}`);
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

// Middleware to validate userId presence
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
        message: "User not authenticated",
        statusCode: 401,
      },
    });
  }
  next();
};
