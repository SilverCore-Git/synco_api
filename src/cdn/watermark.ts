import sharp from 'sharp';
import { PDFDocument, rgb, degrees } from 'pdf-lib';
import fs from 'fs/promises';
import { readFileSync } from 'fs';

export async function watermarkImage(filePath: string, text: string): Promise<void> {
    try {
        const imageBuffer = await fs.readFile(filePath);
        const metadata = await sharp(imageBuffer).metadata();
        const width = metadata.width || 800;
        const height = metadata.height || 600;

        // Create a repeating SVG pattern to cover the entire image
        const svgImage = `
            <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
                <defs>
                    <pattern id="watermark" x="0" y="0" width="350" height="200" patternUnits="userSpaceOnUse" patternTransform="rotate(-30)">
                        <text 
                            x="0" 
                            y="100" 
                            fill="rgba(255, 255, 255, 0.25)" 
                            font-size="40" 
                            font-weight="bold" 
                            font-family="sans-serif"
                        >
                            ${text}
                        </text>
                    </pattern>
                </defs>
                <rect x="0" y="0" width="100%" height="100%" fill="url(#watermark)" />
            </svg>
        `;

        const svgBuffer = Buffer.from(svgImage);

        const watermarkedBuffer = await sharp(imageBuffer)
            .composite([{ input: svgBuffer, gravity: 'center' }])
            .toBuffer();

        const hiddenSignature = Buffer.from(`[SYNCO_WM]${text} by Synco[/SYNCO_WM]`);
        const finalBuffer = Buffer.concat([watermarkedBuffer, hiddenSignature]);

        await fs.writeFile(filePath, finalBuffer);

    } catch (error) {
        console.error("[Watermark] Erreur lors de l'ajout du filigrane sur l'image :", error);
        throw error;
    }
}

export async function watermarkPDF(filePath: string, text: string): Promise<void> {
    try {
        const pdfBytes = await fs.readFile(filePath);
        const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });

        const pages = pdfDoc.getPages();
        
        for (const page of pages) {
            const { width, height } = page.getSize();
            const fontSize = 35;
            
            // Draw text repeatedly across the page
            const stepX = 250;
            const stepY = 150;
            
            for (let x = -width; x < width * 2; x += stepX) {
                for (let y = -height; y < height * 2; y += stepY) {
                    page.drawText(text, {
                        x: x,
                        y: y,
                        size: fontSize,
                        color: rgb(0.5, 0.5, 0.5),
                        opacity: 0.25,
                        rotate: degrees(-30),
                    });
                }
            }
        }

        const watermarkedPdfBytes = await pdfDoc.save();
        const hiddenSignature = Buffer.from(`[SYNCO_WM]${text} by Synco[/SYNCO_WM]`);
        const finalBytes = new Uint8Array(watermarkedPdfBytes.length + hiddenSignature.length);
        finalBytes.set(watermarkedPdfBytes);
        finalBytes.set(hiddenSignature, watermarkedPdfBytes.length);

        await fs.writeFile(filePath, finalBytes);

    } catch (error) {
        console.error("[Watermark] Erreur lors de l'ajout du filigrane sur le PDF :", error);
        throw error;
    }
}
