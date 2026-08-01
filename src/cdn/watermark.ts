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

        // Create an SVG with the text for the watermark
        // The text is semi-transparent, rotated diagonally, and centered.
        const svgImage = `
            <svg width="${width}" height="${height}">
                <style>
                    .title { fill: rgba(255, 255, 255, 0.4); font-size: ${Math.max(width, height) / 15}px; font-weight: bold; font-family: sans-serif; }
                </style>
                <text 
                    x="50%" 
                    y="50%" 
                    text-anchor="middle" 
                    dominant-baseline="middle" 
                    transform="rotate(-45 ${width / 2} ${height / 2})"
                    class="title"
                >
                    ${text}
                </text>
            </svg>
        `;

        const svgBuffer = Buffer.from(svgImage);

        const watermarkedBuffer = await sharp(imageBuffer)
            .composite([{ input: svgBuffer, gravity: 'center' }])
            .toBuffer();

        await fs.writeFile(filePath, watermarkedBuffer);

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
            const fontSize = Math.max(width, height) / 15;

            page.drawText(text, {
                x: width / 2 - (text.length * fontSize) / 4,
                y: height / 2 - fontSize / 2,
                size: fontSize,
                color: rgb(0.5, 0.5, 0.5),
                opacity: 0.3,
                rotate: degrees(-45),
            });
        }

        const watermarkedPdfBytes = await pdfDoc.save();
        await fs.writeFile(filePath, watermarkedPdfBytes);

    } catch (error) {
        console.error("[Watermark] Erreur lors de l'ajout du filigrane sur le PDF :", error);
        throw error;
    }
}
