/**
 * CONTRÔLEURS D'ORGANISATION
 */

import { Request, Response } from "express";
import { OrganizationService } from "@/services/organizationService";
import { CreateOrganizationPayload } from "@/utils/validation";
import { AppError } from "@/middlewares/error";

export class OrganizationController {
  /**
   * POST /organizations
   * Crée une nouvelle organisation
   */
  static async createOrganization(req: Request, res: Response) {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "Utilisateur non authentifié", 401);
      }

      const payload: CreateOrganizationPayload = req.body;

      const organization = await OrganizationService.createOrganization(
        userId,
        {
          name: payload.name,
          slug: payload.slug,
          description: payload.description,
          isPrivate: payload.isPrivate,
          enforceE2EE: payload.enforceE2EE,
          dataLocation: payload.dataLocation,
        }
      );

      res.status(201).json({
        success: true,
        data: organization,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
      }

      res.status(500).json({
        success: false,
        error: {
          code: "ORG_CREATION_ERROR",
          message: "Erreur lors de la création de l'organisation",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * GET /organizations/:organizationId
   * Récupère les détails d'une organisation
   */
  static async getOrganization(req: Request, res: Response) {
    try {
      const { organizationId } = req.params;

      const organization = await OrganizationService.getOrganizationById(
        organizationId
      );

      res.status(200).json({
        success: true,
        data: organization,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
      }

      res.status(500).json({
        success: false,
        error: {
          code: "FETCH_ERROR",
          message: "Erreur lors de la récupération de l'organisation",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });
    }
  }
}
