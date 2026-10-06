import { Router, Request, Response } from 'express';
import * as validators from '@/validators/index.js';
import { getLinkPreview } from '@/services/linkPreview/linkPreviewService.js';
import { signImagePreviewTicket } from '@/utils/imagePreviewTicket.js';

const router = Router();

// GET /api/link-preview?url=... - Open Graph embed for a link pasted in a message
//
// Les messages sont chiffrés de bout en bout (cf. Message/DMMessage dans
// schema.prisma) : synco_api ne voit jamais leur contenu en clair et ne peut
// donc pas détecter lui-même les liens qu'ils contiennent. C'est le client,
// qui a le texte déchiffré, qui extrait l'URL et appelle cette route — qui ne
// reçoit et ne journalise que ce lien, jamais le message.
router.get('/', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const parsed = validators.linkPreviewQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Lien invalide' });
      return;
    }

    const result = await getLinkPreview(parsed.data.url);
    if (!result.ok || !result.preview) {
      res.status(422).json({ error: result.error || 'Impossible de générer un aperçu pour ce lien' });
      return;
    }

    // getLinkPreview() est caché jusqu'à 1h (linkPreviewService.ts) : signer
    // le ticket ICI, à chaque réponse, plutôt que l'enregistrer dans l'objet
    // mis en cache, pour qu'il ne soit jamais rendu à un client avec un
    // ticket déjà expiré par une réponse servie depuis ce cache.
    const preview = { ...result.preview };
    if (preview.image) {
      const ticket = signImagePreviewTicket(preview.image);
      preview.image = `/api/link-preview-image?url=${encodeURIComponent(preview.image)}&t=${encodeURIComponent(ticket)}`;
    }

    res.json(preview);

  }
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

export default router;
