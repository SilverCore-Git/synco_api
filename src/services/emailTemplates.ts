export function buildNotificationEmailTemplate(title: string, body: string, ctaLink?: string, ctaText?: string): string {
  const buttonHtml = ctaLink
    ? `
      <div style="text-align: center; margin-top: 30px;">
        <a href="${ctaLink}" style="background-color: #128a60; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">
          ${ctaText || 'Voir la notification'}
        </a>
      </div>
    `
    : '';

  return `
    <!DOCTYPE html>
    <html lang="fr">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title}</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f4f4f5; margin: 0; padding: 0; }
        .container { max-width: 600px; margin: 40px auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.05); }
        .header { background-color: #111111; padding: 24px; text-align: center; }
        .header h1 { color: #ffffff; margin: 0; font-size: 24px; letter-spacing: -0.5px; }
        .content { padding: 32px; color: #3f3f46; line-height: 1.6; font-size: 16px; }
        .footer { background-color: #fafafa; padding: 20px; text-align: center; color: #a1a1aa; font-size: 13px; border-top: 1px solid #f4f4f5; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>Synco</h1>
        </div>
        <div class="content">
          <h2 style="color: #18181b; margin-top: 0;">${title}</h2>
          <p>${body.replace(/\\n/g, '<br>')}</p>
          ${buttonHtml}
        </div>
        <div class="footer">
          Vous recevez cet email car vous avez activé les notifications par email dans vos paramètres Synco.<br>
          Pour vous désabonner, rendez-vous dans les paramètres de votre compte.
        </div>
      </div>
    </body>
    </html>
  `;
}
