import { Request, Response, NextFunction } from 'express';
import { type User, clerkClient } from '@clerk/express';

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      user?: User;
    }
  }
}

export const authMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    
    if (!token) {
      res.status(401).json({ error: 'Unauthorized: Missing token' });
      return;
    }

    const decoded = await clerkClient.verifyToken(token);
    const user = await clerkClient.users.getUser(decoded.sub);

    req.userId = decoded.sub;
    req.user = user;

    next();
    
  } catch (error) {
    res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
};

export const handleErrors = (
  err: Error,
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  console.error(err);
  res.status(500).json({ error: 'Internal Server Error' });
};
