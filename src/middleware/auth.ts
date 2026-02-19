import { Request, Response, NextFunction } from 'express';


export const handleErrors = (
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  console.error(err);
  res.status(500).json({ error: 'Internal Server Error' });
};
