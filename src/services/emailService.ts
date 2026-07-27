import nodemailer from 'nodemailer';
import 'dotenv/config';

interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

// Configurer le transporteur SMTP à partir des variables d'environnement
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.mailtrap.io',
  port: parseInt(process.env.SMTP_PORT || '2525', 10),
  secure: process.env.SMTP_SECURE === 'true', // true pour 465, false pour les autres ports
  auth: {
    user: process.env.SMTP_USER || 'test',
    pass: process.env.SMTP_PASS || 'test',
  },
});

/**
 * Envoie un email générique en utilisant Nodemailer
 */
export async function sendEmail({ to, subject, html, text }: SendEmailOptions): Promise<boolean> {
  try {
    const from = process.env.SMTP_FROM || '"Synco" <noreply@synco.com>';

    const info = await transporter.sendMail({
      from,
      to,
      subject,
      text: text || html.replace(/<[^>]*>?/gm, ''), // Fallback text brut si non fourni
      html,
    });

    console.log(`[Email] Envoyé à ${to}: ${info.messageId}`);
    return true;
  } catch (error) {
    console.error(`[Email] Erreur lors de l'envoi à ${to}:`, error);
    return false;
  }
}
