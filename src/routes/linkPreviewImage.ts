import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { verifyImagePreviewTicket } from '@/utils/imagePreviewTicket.js';
import { fetchLinkPreviewImage } from '@/services/linkPreview/linkPreviewImageFetchService.js';

const router = Router();

const querySchema = z.object({
    url: z.string().url().max(2048),
    t: z.string().min(1).max(4096),
});

// GET /api/link-preview-image?url=...&t=... - proxy de l'image og:image d'un
// aperçu de lien, affichée par <img src> côté client.
//
// Forcément PUBLIQUE (montée avant authMiddleware, cf. index.html) : une
// balise <img> ne peut porter aucun en-tête Authorization. `t` est un ticket
// HMAC signé par routes/linkPreview.ts (authentifié) pour CETTE URL précise,
// sans quoi ce point d'accès serait un proxy d'image ouvert à quiconque.
router.get('/', async (req: Request, res: Response): Promise<void> => {

  try {

    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).end();
      return;
    }

    if (!verifyImagePreviewTicket(parsed.data.t, parsed.data.url)) {
      res.status(403).end();
      return;
    }

    const result = await fetchLinkPreviewImage(parsed.data.url);
    if (!result.ok || !result.body || !result.contentType) {
      res.status(422).end();
      return;
    }

    // Le Content-Type renvoyé vient de detectImageContentType() (magic bytes),
    // jamais de l'en-tête déclaré par le serveur distant — mais défense en
    // profondeur quand même : si cette page était un jour ouverte en
    // navigation directe (clic droit « ouvrir l'image dans un nouvel
    // onglet ») plutôt que via <img>, ces en-têtes empêchent le navigateur
    // de la traiter comme autre chose qu'une image inerte servie depuis
    // notre origine.
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', 'inline; filename="preview"');
    res.setHeader('Cache-Control', 'public, max-age=3600, immutable');
    res.send(result.body);

  }
  catch (error) {
    console.error(error);
    res.status(500).end();
  }

});

export default router;
