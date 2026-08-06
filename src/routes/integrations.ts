import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';

interface AuthRequest extends Request {
  user?: {
    id: string;
    [key: string]: any;
  };
}

const router = Router();

// Save Notion Token
router.post('/notion/token', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { token, workspaceId } = req.body;
    if (!token) return res.status(400).json({ error: 'Token is required' });

    await prisma.user.update({
      where: { id: userId },
      data: {
        notionAccessToken: token,
        notionWorkspaceId: workspaceId || null,
      },
    });

    res.json({ success: true });
  } catch (error) {
    console.error('[Notion] Error saving token:', error);
    res.status(500).json({ error: 'Failed to save Notion token' });
  }
});

// Delete Notion Token
router.delete('/notion/token', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    await prisma.user.update({
      where: { id: userId },
      data: {
        notionAccessToken: null,
        notionWorkspaceId: null,
      },
    });

    res.json({ success: true });
  } catch (error) {
    console.error('[Notion] Error deleting token:', error);
    res.status(500).json({ error: 'Failed to delete Notion token' });
  }
});

// Get Notion Page Preview
router.get('/notion/preview', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { url } = req.query;
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'URL is required' });
    }

    // Extract page ID from URL (last 32 hex chars)
    const match = url.match(/[a-f0-9]{32}/i);
    if (!match) {
      return res.status(400).json({ error: 'Invalid Notion URL' });
    }
    const pageId = match[0];

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { notionAccessToken: true }
    });

    if (!user?.notionAccessToken) {
      return res.status(403).json({ error: 'Notion not connected' });
    }

    const response = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
      headers: {
        'Authorization': `Bearer ${user.notionAccessToken}`,
        'Notion-Version': '2022-06-28'
      }
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('[Notion API Error]', errorData);
      return res.status(response.status).json({ error: 'Failed to fetch Notion page' });
    }

    const data = await response.json();
    
    let title = 'Untitled';
    if (data.properties) {
      const titleProp = Object.values(data.properties).find((p: any) => p.type === 'title') as any;
      if (titleProp && titleProp.title && titleProp.title.length > 0) {
        title = titleProp.title[0].plain_text;
      }
    }

    let icon = null;
    let iconType = null;
    if (data.icon) {
      iconType = data.icon.type;
      if (iconType === 'emoji') {
        icon = data.icon.emoji;
      } else if (iconType === 'external') {
        icon = data.icon.external.url;
      } else if (iconType === 'file') {
        icon = data.icon.file.url;
      }
    }

    res.json({
      title,
      icon,
      iconType,
      url: data.url || url,
      lastEdited: data.last_edited_time
    });

  } catch (error) {
    console.error('[Notion] Error fetching preview:', error);
    res.status(500).json({ error: 'Failed to fetch preview' });
  }
});

export default router;
