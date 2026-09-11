import type { Request, Response, NextFunction } from 'express';
import type { Notification, NotificationToken } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

declare global {
  namespace Express {
    interface Request {
      notification?: Notification;
      token?: NotificationToken;
    }
  }
}

export const notificationPermission = (type: string) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user!.sub;
    const resourceUserId = req.params.userId || req.body.userId;

    if (userId === resourceUserId) {
      return next();
    }

    if (!getPermission(userId, resourceUserId, type)) {
      return res.status(403).json({
        error: 'Forbidden: You do not have permission to access this resource'
      });
    }

    next();
  };
};

export const validateNotificationOwnership = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const id = String(req.params.id);

  try {
    const notification = await prisma.notification.findUnique({
      where: { id }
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

    req.notification = notification;
    next();
  } catch (error) {
    next(error);
  }
};

export const validateTokenOwnership = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const id = String(req.params.id);

  try {
    const token = await prisma.notificationToken.findUnique({
      where: { id }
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

    req.token = token;
    next();
  } catch (error) {
    next(error);
  }
};

const getPermission = (_userId: string, _resourceUserId: string, _type: string): boolean => {
  return false;
};
