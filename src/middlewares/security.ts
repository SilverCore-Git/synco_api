import { Request, Response, NextFunction } from "express";
import helmet from "helmet";
import cors from "cors";
import { logger } from "@/utils/logger";


// Helmet security headers
export const securityHeaders = helmet({

  // CSP
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      connectSrc: ["'self'", "https://api.clerk.com", "wss://localhost:3434"], // a revoir pour prod
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"],
      fontSrc: ["'self'", "https:", "data:"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: [], // Force HTTP -> HTTPS
    },
  },

  dnsPrefetchControl: { allow: false },
  frameguard: { action: "deny" },

  // HSTS
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  },

  ieNoOpen: true,
  noSniff: true,
  originAgentCluster: true,
  permittedCrossDomainPolicies: { permittedPolicies: "none" },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  xssFilter: false,
  crossOriginOpenerPolicy: { policy: "same-origin" },
  crossOriginResourcePolicy: { policy: "same-origin" },

});


// CORS config
export const corsConfig = cors({
  origin: process.env.CORS_ORIGIN || "http://localhost:3000", // a revoir pour prod
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  maxAge: 86400, // 24h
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
    const { method, path, ip } = req;
    const statusCode = res.statusCode;
    
    // Récupération sécurisée du userId (Clerk)
    const userId = (req as any).auth?.userId || "UNAUTHENTICATED";

    const logData = {
      timestamp: new Date().toISOString(),
      method,
      path,
      userId,
      statusCode,
      duration: `${duration}ms`,
      ip,
      userAgent: req.get("user-agent"),
    };

    if (["POST", "PUT", "DELETE", "PATCH"].includes(method))
    {
      logger.info(`[AUDIT] ${method} ${path}`, logData);
    } 
    else if (statusCode >= 400)
    {
      logger.warn(`[ACCESS_ERROR] ${method} ${path}`, logData);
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

  if (
      req.get("content-length") 
      && parseInt(req.get("content-length")!) > maxSize
  )
  {

    res.status(413).json({
      success: false,
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Payload too large (max 10 MB)",
        statusCode: 413,
      },
    });

    return;

  }

  next();

};
