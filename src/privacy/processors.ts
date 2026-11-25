import type { Processor, ProcessorId } from './catalogTypes.js';

/**
 * Sous-traitants et composants qui reçoivent des données (C2 §2.7, §12 ; page publique, « Avec qui
 * nous partageons »). Aucune information d'entreprise n'est inventée : localisation, garanties et
 * prestataires inconnus restent marqués [À VALIDER PAR UN JURISTE].
 */
const TO_VALIDATE = '[À VALIDER PAR UN JURISTE]';

export const PROCESSORS = {
    fcm: {
        id: 'fcm',
        name: 'Google Firebase (FCM)',
        purpose: 'Notifications push (Android, web)',
        receives: "Jeton de l'appareil, nom de l'expéditeur, nom de l'espace",
        location: TO_VALIDATE,
        publicListed: true,
    },
    apns: {
        id: 'apns',
        name: 'Apple (APNs)',
        purpose: 'Notifications push (iOS)',
        receives: "Jeton de l'appareil, nom de l'expéditeur, nom de l'espace",
        location: TO_VALIDATE,
        publicListed: true,
    },
    openai: {
        id: 'openai',
        name: 'OpenAI',
        purpose: 'Synco AI, quand votre organisation choisit ce fournisseur',
        receives: 'Le texte de la conversation',
        location: TO_VALIDATE,
        publicListed: true,
    },
    mistral: {
        id: 'mistral',
        name: 'Mistral',
        purpose: 'Synco AI, quand votre organisation choisit ce fournisseur',
        receives: 'Le texte de la conversation',
        location: TO_VALIDATE,
        publicListed: true,
    },
    gemini: {
        id: 'gemini',
        name: 'Google (Gemini)',
        purpose: 'Synco AI, quand votre organisation choisit ce fournisseur',
        receives: 'Le texte de la conversation',
        location: TO_VALIDATE,
        publicListed: true,
    },
    google_calendar: {
        id: 'google_calendar',
        name: 'Google Agenda',
        purpose: 'La synchronisation que vous activez',
        receives: 'Vos évènements',
        location: TO_VALIDATE,
        publicListed: true,
    },
    smtp: {
        id: 'smtp',
        name: "Service d'envoi d'e-mails",
        purpose: 'E-mails de sécurité, invitations, rapports',
        receives: 'Votre adresse, le contenu du message',
        location: `${TO_VALIDATE} prestataire à nommer`,
        publicListed: true,
    },
    keycloak: {
        id: 'keycloak',
        name: "Service d'identification (Keycloak)",
        purpose: 'Connexion',
        receives: 'E-mail, nom, mot de passe protégé',
        location: `${TO_VALIDATE} hébergement à préciser`,
        publicListed: true,
    },
    livekit: {
        id: 'livekit',
        name: "Service d'appels (LiveKit)",
        purpose: 'Appels audio et vidéo, chiffrés de bout en bout',
        receives: 'Identifiants des participants',
        location: `${TO_VALIDATE} hébergement à préciser`,
        publicListed: true,
    },
    // Tant que le lot R7 n'a pas remplacé ce service par des initiales générées par Synco, il doit
    // figurer dans le tableau public (note interne de C2_page_rgpd_site.md).
    ui_avatars: {
        id: 'ui_avatars',
        name: 'ui-avatars.com',
        purpose: "Image des notifications push (à supprimer, lot R7)",
        receives: "Le nom de l'expéditeur",
        location: TO_VALIDATE,
        publicListed: true,
    },
    cdn: {
        id: 'cdn',
        name: 'Synco CDN (composant de Synco)',
        purpose: 'Stockage des fichiers chiffrés',
        receives: 'Fichiers chiffrés de bout en bout, tailles',
        location: `${TO_VALIDATE} hébergement à préciser`,
        publicListed: false,
    },
    // Recherche en ligne de Synco AI (catalogue L14 §8.9, L15-web) : le runtime de l'org appelle le service qu'elle a
    // choisi (Staan par défaut, PC91 ; Mojeek, SearXNG auto-hébergé, Brave). L'org signe son contrat (DPA) ; la page
    // « Mes données » nomme le service déclaré par le runtime. Les sites lus voient l'adresse IP du runtime de l'org.
    web_search: {
        id: 'web_search',
        name: 'Service de recherche web (choisi par votre organisation)',
        purpose: 'Recherche en ligne de Synco AI, quand votre organisation l\'active et que vous l\'acceptez',
        receives: 'Le texte des recherches de l\'agent et les adresses des pages lues, sans votre identité',
        location: `${TO_VALIDATE} celle du service configuré par votre organisation`,
        publicListed: true,
    },
    keyguard: {
        id: 'keyguard',
        name: 'Synco Keyguard (composant de Synco)',
        purpose: 'Récupération du compte par code PIN',
        receives: 'Clé OPRF par identifiant de compte',
        location: `${TO_VALIDATE} hébergement à préciser`,
        publicListed: false,
    },
} as const satisfies { readonly [K in ProcessorId]: Processor & { readonly id: K } };
