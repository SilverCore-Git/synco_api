/**
 * Security middleware - Headers, rate limiting, CORS
 */

import { Request, Response, NextFunction } from "express";
import helmet from "helmet";
import cors from "cors";

// Helmet security headers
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
    maxAge: 31536000, // 1 year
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
  maxAge: 86400, // 24 hours
});

// Audit logging middleware
export const auditLog = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const start = Date.now();

  res.on("finish", () => {
    const duration = Date.now() - start;
    
    // Log sensitive operations
    if (["POST", "PUT", "DELETE", "PATCH"].includes(req.method)) {
      console.log(
        `[AUDIT] ${req.method} ${req.path} - User: ${req.auth?.userId || "UNAUTHENTICATED"} - Status: ${res.statusCode} - Duration: ${duration}ms`
      );
    }
  });

  next();
};

// Payload size limiter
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
        message: "Payload too large (max 10 MB)",
        statusCode: 413,
      },
    });
  }

  next();
};
