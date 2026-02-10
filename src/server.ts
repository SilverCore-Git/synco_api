/**
 * SILVERTEAMS API - SERVEUR PRINCIPAL
 * 
 * Point d'entrée de l'application backend.
 * Configure Express, Socket.io, middlewares, routes et base de données.
 * 
 * ARCHITECTURE:
 * - Express pour les endpoints REST
 * - Socket.io pour la communication temps réel
 * - Prisma + PostgreSQL pour la persistence
 * - Clerk pour l'authentification
 * - Zod pour la validation
 * 
 * SÉCURITÉ:
 * - E2EE: Messages chiffrés côté client, serveur ne déchiffre jamais
 * - JWT Clerk: Authentification via tokens Clerk
 * - CORS strict: Configuration CORS limitée
 * - Helmet: Headers de sécurité HTTP
 */

import "dotenv/config";
import express from "express";
import http from "http";
import { PrismaClient } from "@prisma/client";
import { SocketService } from "@/sockets/socketService";

// Middlewares de sécurité
import { securityHeaders, corsConfig, auditLog, limitPayloadSize } from "@/middlewares/security";
import { clerkAuth } from "@/middlewares/auth";
import { errorHandler, notFoundHandler } from "@/middlewares/error";

// Routes
import healthRoutes from "@/routes/health";
import messagesRoutes from "@/routes/messages";
import usersRoutes from "@/routes/users";
import organizationsRoutes from "@/routes/organizations";
import channelsRoutes from "@/routes/channels";

// Configuration
const PORT = parseInt(process.env.PORT || "3000");
const HOST = process.env.HOST || "localhost";
const NODE_ENV = process.env.NODE_ENV || "development";

// Initialisation de l'application
const app = express();
const server = http.createServer(app);
const prisma = new PrismaClient();

// =====================================================
// MIDDLEWARES DE SÉCURITÉ GLOBAUX
// =====================================================

// Headers de sécurité (Helmet)
app.use(securityHeaders);

// CORS configuration
app.use(corsConfig);

// Limiter la taille des payloads
app.use(express.json({ limit: "10mb" }));
app.use(limitPayloadSize);

// Audit logging
app.use(auditLog);

// Authentification Clerk (effectue la validation JWT)
app.use(clerkAuth);

// =====================================================
// SOCKET.IO - COMMUNICATION TEMPS RÉEL
// =====================================================

const socketService = new SocketService(server);
console.log("[SOCKET.IO] Service initialisé");

// Exporter l'instance Socket.io pour utilisation dans les contrôleurs si nécessaire
app.locals.socketIO = socketService.getIO();

// =====================================================
// ROUTES
// =====================================================

// Routes de santé (pas d'authentification requise)
app.use("/health", healthRoutes);
app.use("/status", healthRoutes);

// Routes API avec authentification
app.use("/api/v1/messages", messagesRoutes);
app.use("/api/v1/users", usersRoutes);
app.use("/api/v1/organizations", organizationsRoutes);
app.use("/api/v1/channels", channelsRoutes);

// =====================================================
// ROUTES SUPPLÉMENTAIRES
// =====================================================

/**
 * GET /api/v1
 * Point de terminaison racine API
 */
app.get("/api/v1", (req, res) => {
  res.status(200).json({
    success: true,
    data: {
      name: "SilverTeams API",
      version: "1.0.0",
      description: "Backend API pour SilverTeams - SaaS Discord-like professionnel et souverain",
      environment: NODE_ENV,
      endpoints: {
        messages: "/api/v1/messages",
        users: "/api/v1/users",
        organizations: "/api/v1/organizations",
        channels: "/api/v1/channels",
      },
    },
    timestamp: new Date().toISOString(),
  });
});

// =====================================================
// GESTION DES ERREURS
// =====================================================

// Route non trouvée
app.use(notFoundHandler);

// Middleware global de gestion des erreurs (doit être le dernier)
app.use(errorHandler);

// =====================================================
// GRACEFUL SHUTDOWN
// =====================================================

const gracefulShutdown = async () => {
  console.log("[SERVER] Arrêt gracieux en cours...");

  try {
    // Fermer le serveur HTTP
    server.close(async () => {
      console.log("[SERVER] Serveur HTTP fermé");

      // Fermer la connexion Prisma
      await prisma.$disconnect();
      console.log("[DATABASE] Connexion fermée");

      process.exit(0);
    });

    // Force close after 10 seconds
    setTimeout(() => {
      console.error("[SERVER] Arrêt forcé après timeout");
      process.exit(1);
    }, 10000);
  } catch (error) {
    console.error("[SERVER] Erreur lors de l'arrêt:", error);
    process.exit(1);
  }
};

process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);

// =====================================================
// DÉMARRAGE DU SERVEUR
// =====================================================

const start = async () => {
  try {
    // Vérifier la connexion à la base de données
    await prisma.$queryRaw`SELECT 1`;
    console.log("[DATABASE] ✓ Connexion PostgreSQL établie");

    // Démarrer le serveur HTTP
    server.listen(PORT, HOST, () => {
      console.log(`
╔════════════════════════════════════════════════════════╗
║        🚀 SilverTeams API - Backend Started             ║
╠════════════════════════════════════════════════════════╣
║ Environment: ${NODE_ENV.padEnd(42)} ║
║ Host:        ${`${HOST}:${PORT}`.padEnd(42)} ║
║ Protocol:    http${(NODE_ENV === "production" ? "s" : "").padEnd(39)} ║
║ Socket.io:   ✓ Connecté                               ║
║ Database:    ✓ PostgreSQL                              ║
║ Security:    ✓ Helmet + CORS                           ║
║ E2EE:        ✓ Messages chiffrés                       ║
╠════════════════════════════════════════════════════════╣
║ Health Check: http://${`${HOST}:${PORT}/health`.padEnd(37)} ║
║ API Root:     http://${`${HOST}:${PORT}/api/v1`.padEnd(38)} ║
╚════════════════════════════════════════════════════════╝
      `);
    });
  } catch (error) {
    console.error("[FATAL] Erreur lors du démarrage du serveur:", error);
    process.exit(1);
  }
};

start();

export default app;
