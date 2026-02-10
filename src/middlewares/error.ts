/**
 * MIDDLEWARE DE GESTION DES ERREURS
 * 
 * Gère les erreurs de manière centralisée et cohérente.
 */

import { Request, Response, NextFunction } from "express";
import { ApiError } from "@/types";

export class AppError extends Error {
  constructor(
    public code: string,
    public message: string,
    public statusCode: number = 500,
    public details?: Record<string, unknown>
  ) {
    super(message);
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

// Middleware global de gestion des erreurs
export const errorHandler = (
  error: Error | AppError,
  req: Request,
  res: Response,
  next: NextFunction
) => {
  console.error("[ERROR]", error);

  if (error instanceof AppError) {
    return res.status(error.statusCode).json({
      success: false,
      error: {
        code: error.code,
        message: error.message,
        statusCode: error.statusCode,
        details: error.details,
      },
      timestamp: new Date().toISOString(),
    });
  }

  // Erreur générique
  res.status(500).json({
    success: false,
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "Une erreur serveur est survenue",
      statusCode: 500,
    },
    timestamp: new Date().toISOString(),
  });
};

// Middleware pour les routes non trouvées
export const notFoundHandler = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  res.status(404).json({
    success: false,
    error: {
      code: "NOT_FOUND",
      message: `Route ${req.method} ${req.path} non trouvée`,
      statusCode: 404,
    },
    timestamp: new Date().toISOString(),
  });
};
