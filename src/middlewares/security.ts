/**
 * MIDDLEWARE DE SÉCURITÉ
 * 
 * Headers de sécurité, rate limiting, CORS, etc.
 */

import { Request, Response, NextFunction } from "express";
import helmet from "helmet";
import cors from "cors";

// Helmet pour les headers de sécurité
export const securityHeaders = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
    },
  },
  hsts: {
    maxAge: 31536000, // 1 an
    includeSubDomains: true,
    preload: true,
  },
});

// CORS configuration
export const corsConfig = cors({
  origin: process.env.CORS_ORIGIN || "http://localhost:3000",
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  maxAge: 86400, // 24 heures
});

// Middleware pour logger les requêtes sensibles
export const auditLog = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const start = Date.now();

  res.on("finish", () => {
    const duration = Date.now() - start;
    
    // Log les opérations sensibles
    if (["POST", "PUT", "DELETE", "PATCH"].includes(req.method)) {
      console.log(
        `[AUDIT] ${req.method} ${req.path} - User: ${req.auth?.userId || "UNAUTHENTICATED"} - Status: ${res.statusCode} - Duration: ${duration}ms`
      );
    }
  });

  next();
};

// Middleware pour limiter la taille des payloads
export const limitPayloadSize = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const maxSize = 10 * 1024 * 1024; // 10 MB

  if (req.get("content-length") && parseInt(req.get("content-length")!) > maxSize) {
    return res.status(413).json({
      success: false,
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Payload trop volumineux (max 10 MB)",
        statusCode: 413,
      },
    });
  }

  next();
};
