import dotenv from "dotenv";
dotenv.config();
import express from "express";
import http from "http";
import { PrismaClient } from "@prisma/client";
import { SocketService } from "@/sockets/socketService";

// Middlewares de sécurité
import { securityHeaders, corsConfig, auditLog, limitPayloadSize } from "@/middlewares/security";
import { clerkAuth } from "@/middlewares/auth";
import { errorHandler, notFoundHandler } from "@/middlewares/error";

import healthRoutes from "@/routes/health";
import messagesRoutes from "@/routes/messages";
import usersRoutes from "@/routes/users";
import organizationsRoutes from "@/routes/organizations";
import channelsRoutes from "@/routes/channels";

const PORT = parseInt(process.env.PORT || "3000");
const HOST = process.env.HOST || "localhost";
const NODE_ENV = process.env.NODE_ENV || "development";

const app = express();
const server = http.createServer(app);
const prisma = new PrismaClient();

// Security middlewares
app.use(securityHeaders);
app.use(corsConfig);
app.use(express.json({ limit: "10mb" }));
app.use(limitPayloadSize);
app.use(auditLog);
app.use(clerkAuth); // Clerk JWT validation

// Socket.io real-time communication
const socketService = new SocketService(server);
console.log("[SOCKET.IO] Service initialized");
app.locals.socketIO = socketService.getIO();

// Health routes (no authentication)
app.use("/health", healthRoutes);
app.use("/status", healthRoutes);

// API routes (authentication required)
app.use("/api/v1/messages", messagesRoutes);
app.use("/api/v1/users", usersRoutes);
app.use("/api/v1/organizations", organizationsRoutes);
app.use("/api/v1/channels", channelsRoutes);

// API root endpoint
app.get("/api/v1", (_req, res) => {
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

// Error handling (must be last)
app.use(notFoundHandler);
app.use(errorHandler);

// Graceful shutdown handler
const gracefulShutdown = async () => {
    console.log("[SERVER] Shutting down gracefully...");
    try {
        server.close(async () => {
            console.log("[SERVER] HTTP server closed");
            await prisma.$disconnect();
            console.log("[DATABASE] Connection closed");
            process.exit(0);
        });

        // Force close after 10 seconds
        setTimeout(() => {
            console.error("[SERVER] Forced shutdown after timeout");
            process.exit(1);
        }, 10000);
    } catch (error) {
        console.error("[SERVER] Shutdown error:", error);
        process.exit(1);
    }
};

process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);

// Server startup
const start = async () => {

    try {
    
        await prisma.$queryRaw`SELECT 1`;
        console.log("[DATABASE] ✓ PostgreSQL connection established");

        server.listen(PORT, () => {
            console.log(`
╔════════════════════════════════════════════════════════╗
║        🚀 SilverTeams API - Backend Started            ║
╠════════════════════════════════════════════════════════╣
║ Environment: ${NODE_ENV.padEnd(42)} ║
║ Host:        ${`${HOST}:${PORT}`.padEnd(42)} ║
║ Protocol:    http${(NODE_ENV === "production" ? "s" : "").padEnd(39)} ║
║ Socket.io:   ✓ Connected                                ║
╠════════════════════════════════════════════════════════╣
║ Health Check: http://${`${HOST}:${PORT}/health`.padEnd(37)} ║
║ API Root:     http://${`${HOST}:${PORT}/api/v1`.padEnd(38)} ║
╚════════════════════════════════════════════════════════╝
            `);
        });

    } 
    catch (error) 
    {
        console.error("[FATAL] Server startup error:", error);
        process.exit(1);
    }

};

start();

export default app;