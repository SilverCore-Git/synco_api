import { describe, expect, test } from 'bun:test';
import { buildEmail, type EmailBlock } from './emailBuilder.js';

const EVIL = '<script>alert(1)</script>"\'&';

const ALL_BLOCKS: EmailBlock[] = [
    { type: 'paragraph', text: EVIL },
    { type: 'paragraph', text: ['avant ', { strong: EVIL }, ' ', { code: EVIL }, ' ', { link: 'https://synco.test/x', label: EVIL }], muted: true },
    { type: 'heading', text: EVIL },
    { type: 'quote', text: EVIL },
    { type: 'callout', tone: 'danger', title: EVIL, text: EVIL, markdown: `**gras** ${EVIL}` },
    { type: 'code', value: EVIL, caption: EVIL },
    { type: 'details', items: [{ label: EVIL, value: EVIL }] },
    { type: 'list', items: [EVIL, [{ strong: EVIL }]] },
    { type: 'sender', name: EVIL, context: EVIL },
    { type: 'markdown', text: EVIL },
    { type: 'button', label: EVIL, url: 'https://synco.test/ok' },
    { type: 'divider' },
];

describe('buildEmail', () => {
    test('échappe tout texte fourni, dans chaque bloc et dans la coque', () => {
        const mail = buildEmail({
            subject: EVIL, eyebrow: EVIL, title: EVIL, subtitle: EVIL, preview: EVIL,
            blocks: ALL_BLOCKS,
            cta: { label: EVIL, url: 'https://synco.test/cta' },
            footer: [EVIL, { strong: EVIL }],
        });
        expect(mail.html).not.toContain('<script>');
        expect(mail.html).toContain('&lt;script&gt;');
    });

    test('neutralise les URL non http(s)', () => {
        const mail = buildEmail({
            subject: 's', eyebrow: 'e', footer: 'f',
            blocks: [
                { type: 'button', label: 'b', url: 'javascript:alert(1)' },
                { type: 'paragraph', text: [{ link: 'javascript:alert(2)', label: 'l' }] },
                { type: 'markdown', text: '[x](javascript:alert(3))' },
            ],
        });
        expect(mail.html.toLowerCase()).not.toContain('javascript:');
    });

    test('la version texte reprend le contenu de chaque bloc, sans HTML', () => {
        const mail = buildEmail({
            subject: 'Objet', eyebrow: 'Sécurité', title: 'Titre', subtitle: 'Sous-titre',
            blocks: [
                { type: 'paragraph', text: ['Adresse : ', { strong: 'a@b.c' }] },
                { type: 'code', value: '123456', caption: 'Expire dans 15 minutes' },
                { type: 'details', items: [{ label: 'Appareil', value: 'Firefox' }, { label: 'Vide', value: '  ' }] },
                { type: 'list', items: ['un', 'deux'] },
            ],
            cta: { label: 'Ouvrir Synco', url: 'https://synco.test/' },
            footer: 'Pied',
        });
        expect(mail.subject).toBe('Objet');
        for (const s of ['Titre', 'Sous-titre', 'Adresse : a@b.c', '123456', 'Appareil : Firefox', '- un', '- deux', 'Ouvrir Synco : https://synco.test/', 'Pied']) {
            expect(mail.text).toContain(s);
        }
        expect(mail.text).not.toContain('Vide');
        expect(mail.text).not.toMatch(/<[a-z]/i);
    });

    test('omet les blocs vides', () => {
        const mail = buildEmail({
            subject: 's', eyebrow: 'e', footer: 'f',
            blocks: [{ type: 'quote', text: '   ' }, { type: 'details', items: [] }, { type: 'list', items: [] }],
        });
        expect(mail.html).not.toContain('class="quote"');
        expect(mail.html).not.toContain('class="detail-label"');
    });
});
