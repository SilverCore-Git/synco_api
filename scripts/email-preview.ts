/**
 * Génère chaque e-mail Synco en fichier HTML (et .txt) pour le relire dans un
 * navigateur, sans SMTP ni base de données :
 *
 *   bun run email:preview          → email-previews/index.html
 *
 * Tout nouvel e-mail doit être ajouté à PREVIEWS ci-dessous.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BuiltEmail } from '../src/services/emailBuilder.js';
import { buildNotificationEmail, buildOrgInviteEmail, buildOrgBannedEmail, buildOrgUnbannedEmail } from '../src/services/emailTemplates.js';
import {
    buildEmailChangedEmail, buildPinLockoutEmail, buildPinResetCodeEmail, buildPinResetDoneEmail, buildDeviceEventEmail, buildE2eeMigrationReminderEmail,
} from '../src/services/securityEmails.js';
import { renderReport } from '../src/services/activityReport/render.js';

const APP = 'https://app.synco.example';
process.env.APP_URL ??= APP;

const PREVIEWS: Record<string, () => BuiltEmail> = {
    'notification-mention': () => buildNotificationEmail({
        kind: 'MENTION', sender: { name: 'Camille Martin' }, context: '#produit',
        title: 'Nouvelle mention', body: 'Tu peux relire la spec avant demain ?\nMerci !', ctaLink: `${APP}/org/chat`,
    }),
    'notification-event-invite': () => buildNotificationEmail({
        kind: 'EVENT_INVITE', sender: { name: 'Léa Dubois' }, title: 'Invitation', body: 'Point hebdo produit',
        details: [{ label: 'Date', value: 'Lundi 16 novembre, 10:00 – 11:00' }, { label: 'Lieu', value: 'Salle Jade' }],
        ctaLink: `${APP}/org/agenda`,
    }),
    'notification-task': () => buildNotificationEmail({
        kind: 'TASK_ASSIGNED', sender: { name: 'Hugo Bernard' }, context: 'Sprint 42',
        title: 'Tâche assignée', body: 'Migrer les e-mails sur buildEmail',
        details: [{ label: 'Échéance', value: 'Vendredi 13 novembre' }], ctaLink: `${APP}/org/tasks`,
    }),
    'notification-generic': () => buildNotificationEmail({
        kind: 'GENERIC', title: 'Appel manqué de Camille Martin', body: '', ctaLink: APP,
    }),
    'org-invite': () => buildOrgInviteEmail({ organizationName: 'Atelier Nord', inviterName: 'Camille Martin', inviteUrl: `${APP}/invite/abc123` }),
    'org-banned': () => buildOrgBannedEmail('Atelier Nord', 'Contenu **contraire** aux conditions d’utilisation :\n- spam répété\n- usurpation'),
    'org-unbanned': () => buildOrgUnbannedEmail('Atelier Nord', `${APP}/org-id`),
    'security-email-changed': () => buildEmailChangedEmail('nouvelle.adresse@example.com'),
    'security-pin-lockout': () => buildPinLockoutEmail(),
    'security-pin-reset-code': () => buildPinResetCodeEmail('482913'),
    'security-pin-reset-done': () => buildPinResetDoneEmail(),
    'security-device-added': () => buildDeviceEventEmail('Nouvel appareil ajouté', 'L\'appareil « Firefox sur Fedora » a été ajouté à votre compte.'),
    'security-e2ee-migration': () => buildE2eeMigrationReminderEmail('2027-03-31T08:00:00Z', false),
    'security-e2ee-migration-late': () => buildE2eeMigrationReminderEmail('2027-03-31T08:00:00Z', true),
    'activity-report': () => renderReport({
        reportName: 'Hebdo produit', introText: 'Le résumé de la semaine.', scopeLabel: 'Atelier Nord',
        periodLabel: '2 – 8 novembre', appDomain: APP, ctaLink: APP,
        sections: [{
            type: 'TASKS_DUE_SOON', title: 'Tâches à échéance', displayMode: 'DETAILED',
            result: { total: 2, counts: [], items: [
                { label: 'Relire la spec', meta: 'Échéance demain', accent: 'warning' },
                { label: 'Livrer le constructeur d’e-mails', meta: 'Terminé', accent: 'success' },
            ] },
        }],
    }),
};

const outDir = join(import.meta.dir, '..', 'email-previews');
mkdirSync(outDir, { recursive: true });

const links: string[] = [];
for (const [name, build] of Object.entries(PREVIEWS)) {
    try {
        const mail = build();
        writeFileSync(join(outDir, `${name}.html`), mail.html);
        writeFileSync(join(outDir, `${name}.txt`), `Objet : ${mail.subject}\n\n${mail.text}\n`);
        links.push(`<li><a href="${name}.html" target="view">${name}</a> · <a href="${name}.txt" target="view">txt</a><br><small>${mail.subject.replace(/</g, '&lt;')}</small></li>`);
    } catch (err) {
        console.error(`[email-preview] ${name} :`, err);
        process.exitCode = 1;
    }
}

writeFileSync(join(outDir, 'index.html'), `<!doctype html><meta charset="utf-8"><title>E-mails Synco</title>
<style>body{margin:0;display:flex;height:100vh;font:14px system-ui}nav{width:280px;overflow:auto;padding:12px;border-right:1px solid #ddd}
li{margin:0 0 10px}small{color:#777}iframe{flex:1;border:0}</style>
<nav><h3>E-mails Synco</h3><ul>${links.join('')}</ul></nav><iframe name="view" src="${Object.keys(PREVIEWS)[0]}.html"></iframe>`);

console.log(`[email-preview] ${links.length} e-mails → ${join(outDir, 'index.html')}`);
