import { Request, Response, NextFunction } from "express";
import { ZodSchema, ZodError } from "zod";


// Body validation
export const validateBody = (schema: ZodSchema) => {

  return (req: Request, res: Response, next: NextFunction) => {

    try {

      const validated = schema.parse(req.body);
      req.body = validated;
      next();

    } 
    catch (error) 
    {

      if (error instanceof ZodError) 
      {
        res.status(400).json({
          success: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid data",
            statusCode: 400,
            details: error.errors.map((e) => ({
              path: e.path.join("."),
              message: e.message,
            })),
          },
        });
        return;
      }

      next(error);
    
    }
  
  };

};


// Query parameters validation
export const validateQuery = (schema: ZodSchema) => {

  return (req: Request, res: Response, next: NextFunction) => {
  
    try {
  
      const validated = schema.parse(req.query);
      req.query = validated as any;
      next();
  
    } 
    catch (error) 
    {

      if (error instanceof ZodError) 
      {
        res.status(400).json({
          success: false,
          error: {
            code: "QUERY_VALIDATION_ERROR",
            message: "Invalid query parameters",
            statusCode: 400,
            details: error.errors.map((e) => ({
              path: e.path.join("."),
              message: e.message,
            })),
          },
        });
        return;
      }

      next(error);
    
    }
  
  };

};



// Route parameters validation
export const validateParams = (schema: ZodSchema) => {

  return (req: Request, res: Response, next: NextFunction) => {

    try {

      const validated = schema.parse(req.params);
      req.params = validated as any;
      next();

    } 
    catch (error)
    {
    
      if (error instanceof ZodError) 
      {
        
        res.status(400).json({
          success: false,
          error: {
            code: "PARAMS_VALIDATION_ERROR",
            message: "Invalid route parameters",
            statusCode: 400,
            details: error.errors.map((e) => ({
              path: e.path.join("."),
              message: e.message,
            })),
          },
        });

        return;

      }

      next(error);
    
    }
  
  };

};
