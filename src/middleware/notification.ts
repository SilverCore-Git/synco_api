import { prisma } from '../lib/prisma.js';

export const notificationPermission = (type) => {
  return async (req, res, next) => {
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

export const validateNotificationOwnership = async (req, res, next) => {
  const { id } = req.params;

  try {
    const notification = await prisma.notification.findUnique({
      where: { id }
    });

    if (!notification) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    if (notification.userId !== req.user!.sub) {
      return res.status(403).json({
        error: 'Forbidden: This notification does not belong to you'
      });
    }

    req.notification = notification;
    next();
  } catch (error) {
    next(error);
  }
};

export const validateTokenOwnership = async (req, res, next) => {
  const { id } = req.params;

  try {
    const token = await prisma.notificationToken.findUnique({
      where: { id }
    });

    if (!token) {
      return res.status(404).json({ error: 'Token not found' });
    }

    if (token.userId !== req.user!.sub) {
      return res.status(403).json({
        error: 'Forbidden: This token does not belong to you'
      });
    }

    req.token = token;
    next();
  } catch (error) {
    next(error);
  }
};

const getPermission = (userId, resourceUserId, type) => {
  return false;
};
