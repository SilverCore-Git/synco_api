import { Request, Response, NextFunction } from "express";
import { clerkMiddleware, requireAuth } from "@clerk/express";



export const clerkAuth = clerkMiddleware();


export const requireAuthentication = requireAuth();


export const authEnrichment = (req: Request, res: Response, next: NextFunction) => {

  try {
  
    if (req.auth?.userId) {
      console.log(`[AUTH] Authenticated user: ${req.auth.userId}`);
    }
    next();
  
  }
  catch (error)
  {

    console.error("[AUTH ERROR]", error);
    res.status(401).json({
      success: false,
      error: {
        code: "AUTH_FAILED",
        message: "Authentification échouée",
        statusCode: 401,
      },
    });
    return;
  
  }

};


// Middleware to validate userId presence
export const validateUserId = (
  req: Request,
  res: Response,
  next: NextFunction
) => {

  if (!req.auth?.userId)
  {
    res.status(401).json({
      success: false,
      error: {
        code: "MISSING_USER_ID",
        message: "User not authenticated",
        statusCode: 401,
      },
    });
    return;
  }
  
  next();

};
