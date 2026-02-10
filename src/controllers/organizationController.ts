import { Request, Response } from "express";
import { OrganizationService } from "@/services/organizationService";
import { CreateOrganizationPayload } from "@/utils/validation";
import { AppError } from "@/middlewares/error";



export class OrganizationController 
{

  /**
   * Create organization
   */
  static async createOrganization(req: Request, res: Response) 
  {
  
    try {
  
      const userId = req.auth?.userId;
      if (!userId) {
        throw new AppError("UNAUTHORIZED", "User not authenticated", 401);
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

    } 
    catch (error) 
    {
    
      if (error instanceof AppError) 
      {
        res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      res.status(500).json({
        success: false,
        error: {
          code: "ORG_CREATION_ERROR",
          message: "Error creating organization",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }
  

  /**
   * Get organization details
   */
  static async getOrganization(req: Request, res: Response) 
  {
  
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

    } 
    catch (error) 
    {
    
      if (error instanceof AppError) 
    {
        res.status(error.statusCode).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            statusCode: error.statusCode,
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      res.status(500).json({
        success: false,
        error: {
          code: "FETCH_ERROR",
          message: "Error fetching organization",
          statusCode: 500,
        },
        timestamp: new Date().toISOString(),
      });

    }

  }

}
