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
      lastEdited: data.last_edited_time,
      pageId
    });

  } catch (error) {
    console.error('[Notion] Error fetching preview:', error);
    res.status(500).json({ error: 'Failed to fetch preview' });
  }
});

// Search Notion
router.get('/notion/search', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { q, type } = req.query;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { notionAccessToken: true }
    });

    if (!user?.notionAccessToken) {
      return res.status(403).json({ error: 'Notion not connected' });
    }

    const payload: any = {
      query: typeof q === 'string' ? q : '',
      sort: {
        direction: 'descending',
        timestamp: 'last_edited_time'
      }
    };
    
    // Optional filter by 'page' or 'database'
    if (type === 'page' || type === 'database') {
      payload.filter = {
        value: type,
        property: 'object'
      };
    }

    const response = await fetch(`https://api.notion.com/v1/search`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${user.notionAccessToken}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('[Notion API Error]', errorData);
      return res.status(response.status).json({ error: 'Failed to search Notion' });
    }

    const data = await response.json();
    
    // Clean up results for frontend
    const results = data.results.map((item: any) => {
      let title = 'Untitled';
      if (item.object === 'database') {
        if (item.title && item.title.length > 0) {
          title = item.title[0].plain_text;
        }
      } else if (item.properties) {
        const titleProp = Object.values(item.properties).find((p: any) => p.type === 'title') as any;
        if (titleProp && titleProp.title && titleProp.title.length > 0) {
          title = titleProp.title[0].plain_text;
        }
      }

      let icon = null;
      let iconType = null;
      if (item.icon) {
        iconType = item.icon.type;
        if (iconType === 'emoji') {
          icon = item.icon.emoji;
        } else if (iconType === 'external') {
          icon = item.icon.external.url;
        } else if (iconType === 'file') {
          icon = item.icon.file.url;
        }
      }

      return {
        id: item.id,
        object: item.object,
        title,
        icon,
        iconType,
        url: item.url,
        lastEdited: item.last_edited_time
      };
    });

    res.json({ results });

  } catch (error) {
    console.error('[Notion] Error searching:', error);
    res.status(500).json({ error: 'Failed to search Notion' });
  }
});

// Get all databases (for task creation selection)
router.get('/notion/databases', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { notionAccessToken: true }
    });

    if (!user?.notionAccessToken) {
      return res.status(403).json({ error: 'Notion not connected' });
    }

    const response = await fetch(`https://api.notion.com/v1/search`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${user.notionAccessToken}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        filter: {
          value: 'database',
          property: 'object'
        }
      })
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('[Notion API Error]', errorData);
      return res.status(response.status).json({ error: 'Failed to fetch Notion databases' });
    }

    const data = await response.json();
    const databases = data.results.map((db: any) => ({
      id: db.id,
      title: db.title && db.title.length > 0 ? db.title[0].plain_text : 'Untitled Database'
    }));

    res.json({ databases });

  } catch (error) {
    console.error('[Notion] Error fetching databases:', error);
    res.status(500).json({ error: 'Failed to fetch Notion databases' });
  }
});

// Create a Notion Page/Task
router.post('/notion/pages', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { databaseId, title, content } = req.body;
    if (!databaseId || !title) {
      return res.status(400).json({ error: 'databaseId and title are required' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { notionAccessToken: true }
    });

    if (!user?.notionAccessToken) {
      return res.status(403).json({ error: 'Notion not connected' });
    }

    // Split content if it is very long (Notion blocks max 2000 chars)
    // For simplicity, we just create one paragraph block or truncate.
    const textContent = typeof content === 'string' ? content.substring(0, 2000) : '';

    const payload = {
      parent: { database_id: databaseId },
      properties: {
        // Notion database default title property is typically "Name" or "title" type.
        // We can just use the type "title" generically across databases.
        "title": {
          title: [
            {
              text: {
                content: title
              }
            }
          ]
        }
      },
      children: [
        {
          object: 'block',
          type: 'paragraph',
          paragraph: {
            rich_text: [
              {
                type: 'text',
                text: {
                  content: textContent || 'Créé depuis Synco'
                }
              }
            ]
          }
        }
      ]
    };

    const response = await fetch(`https://api.notion.com/v1/pages`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${user.notionAccessToken}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('[Notion API Error]', errorData);
      return res.status(response.status).json({ error: 'Failed to create Notion page' });
    }

    const data = await response.json();
    res.json({ success: true, pageId: data.id, url: data.url });

  } catch (error) {
    console.error('[Notion] Error creating page:', error);
    res.status(500).json({ error: 'Failed to create Notion page' });
  }
});

// Query a Database (for Read-only view in Phase 4)
router.post('/notion/databases/:id/query', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { id } = req.params;
    
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { notionAccessToken: true }
    });

    if (!user?.notionAccessToken) {
      return res.status(403).json({ error: 'Notion not connected' });
    }

    const response = await fetch(`https://api.notion.com/v1/databases/${id}/query`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${user.notionAccessToken}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(req.body || {})
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('[Notion API Error]', errorData);
      return res.status(response.status).json({ error: 'Failed to query Notion database' });
    }

    const data = await response.json();
    res.json(data);

  } catch (error) {
    console.error('[Notion] Error querying database:', error);
    res.status(500).json({ error: 'Failed to query Notion database' });
  }
});

// Get Notion Page Content (for AI and RAG)
router.get('/notion/pages/:id/content', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { id } = req.params;
    
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { notionAccessToken: true }
    });

    if (!user?.notionAccessToken) {
      return res.status(403).json({ error: 'Notion not connected' });
    }

    // Fetch blocks of the page
    const response = await fetch(`https://api.notion.com/v1/blocks/${id}/children?page_size=100`, {
      headers: {
        'Authorization': `Bearer ${user.notionAccessToken}`,
        'Notion-Version': '2022-06-28'
      }
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('[Notion API Error]', errorData);
      return res.status(response.status).json({ error: 'Failed to fetch Notion page blocks' });
    }

    const data = await response.json();
    
    // Naive block to text conversion for AI summarization
    let markdown = '';
    for (const block of data.results) {
      if (block.type === 'paragraph' && block.paragraph.rich_text) {
        markdown += block.paragraph.rich_text.map((t: any) => t.plain_text).join('') + '\n\n';
      } else if (block.type === 'heading_1' && block.heading_1.rich_text) {
        markdown += '# ' + block.heading_1.rich_text.map((t: any) => t.plain_text).join('') + '\n\n';
      } else if (block.type === 'heading_2' && block.heading_2.rich_text) {
        markdown += '## ' + block.heading_2.rich_text.map((t: any) => t.plain_text).join('') + '\n\n';
      } else if (block.type === 'heading_3' && block.heading_3.rich_text) {
        markdown += '### ' + block.heading_3.rich_text.map((t: any) => t.plain_text).join('') + '\n\n';
      } else if (block.type === 'bulleted_list_item' && block.bulleted_list_item.rich_text) {
        markdown += '- ' + block.bulleted_list_item.rich_text.map((t: any) => t.plain_text).join('') + '\n';
      }
    }

    res.json({ markdown: markdown.trim() || 'Ce document semble vide ou contient des blocs non textuels.' });

  } catch (error) {
    console.error('[Notion] Error reading page content:', error);
    res.status(500).json({ error: 'Failed to read Notion page content' });
  }
});

export default router;
