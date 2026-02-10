import { Router } from "express";

const router = Router();

/**
 * GET /health
 * Vérifier que le serveur est opérationnel
 */
router.get("/health", (_req, res) => {
    res.status(200).json({
        success: true,
        status: "operational",
        timestamp: new Date().toISOString(),
    });
});

/**
 * GET /status
 * Obtenir le statut détaillé du serveur
 */
router.get("/status", (_req, res) => {
    res.status(200).json({
        success: true,
        status: "operational",
        uptime: process.uptime(),
        memoryUsage: process.memoryUsage(),
        timestamp: new Date().toISOString(),
    });
});

export default router;
