import SCoreCDN from '@/services/SCoreCDN';
import { Router, Request, Response } from 'express';
import multer from 'multer';


const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } })
const router = Router();


// GET /api/cdn/upload/:collection - Upload file to the cdn
router.post('/upload/:collection', upload.single('file'), async (req: Request, res: Response) => {

    try {

        const { collection } = req.params;
        const file = req.file; // Le fichier extrait par multer

        if (!file) 
        {
            return res.status(400).json({ error: 'No file uploaded' });
        }

        const result = await SCoreCDN.upload({ collection: String(collection), file });

        res.status(201).json({ 
            message: 'Upload successful',
            collection,
            filename: file.originalname,
            cdnResult: { ...result, iv: undefined, authTag: undefined },
            url: `https://cdn.silvercore.fr${result.downloadUrl.replace('api/v1', 'static')}`
        });

    } 
    catch (error) 
    {
        res.status(500).json({ error: 'Upload failed' });
    }

});


export default router;
