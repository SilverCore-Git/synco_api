import { Router, Request, Response } from 'express';
import multer from 'multer';


const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } })
const router = Router();





export default router;
