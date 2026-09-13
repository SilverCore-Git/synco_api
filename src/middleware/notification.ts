import { Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma.js';

export const notificationPermission = (type: string) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user!.sub;
    const resourceUserId = req.params.userId || req.body.userId;

    if (userId === resourceUserId) {
      return next();
    }

    if (!checkNotificationPermission(userId, resourceUserId, type)) {
      return res.status(403).json({
        error: 'Forbidden: You do not have permission to access this resource'
      });
    }

    next();
  };
};

export const validateNotificationOwnership = async (req: Request, res: Response, next: NextFunction) => {
  const { id } = req.params;

  try {
    const notification = await prisma.notification.findUnique({
      where: { id: String(id) }
    });

    if (!notification) {
      res.status(404).json({ error: 'Notification not found' });
      return;
    }

    if (notification.userId !== req.user!.sub) {
      res.status(403).json({
        error: 'Forbidden: This notification does not belong to you'
      });
      return;
    }

    (req as any).notification = notification;
    return next();
  } catch (error) {
    return next(error);
  }
};

export const validateTokenOwnership = async (req: Request, res: Response, next: NextFunction) => {
  const { id } = req.params;

  try {
    const token = await prisma.notificationToken.findUnique({
      where: { id: String(id) }
    });

    if (!token) {
      res.status(404).json({ error: 'Token not found' });
      return;
    }

    if (token.userId !== req.user!.sub) {
      res.status(403).json({
        error: 'Forbidden: This token does not belong to you'
      });
      return;
    }

    (req as any).token = token;
    return next();
  } catch (error) {
    return next(error);
  }
};

const checkNotificationPermission = (_userId: string, _resourceUserId: string, _type: string): boolean => {
  return false;
};
