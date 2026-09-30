/**
 * Identifiant de l'administrateur principal (« super-admin ») de la plateforme.
 *
 * Volontairement porté par une variable d'environnement et non par une ligne
 * en base : c'est le compte qui distribue et retire le rôle administrateur, il
 * ne doit pas pouvoir être révoqué depuis l'application elle-même.
 *
 * Partagé entre adminMiddleware (accès au panel) et routes/admin.ts (actions
 * réservées) : dupliquer la valeur laissait la porte ouverte à un super-admin
 * sans AdminGrant, donc bloqué hors du panel qu'il est seul à pouvoir peupler.
 */
export const SUPER_ADMIN_ID = process.env.SUPER_ADMIN_ID || 'eeb15bd4-9ab7-4e9a-be65-5d55a4a58c05';

/**
 * Faux si la variable n'est pas configurée : la valeur de repli ci-dessus ne
 * correspond alors à aucun compte réel, donc PERSONNE ne peut donner le rôle
 * administrateur ni sanctionner un administrateur — panne silencieuse dont le
 * symptôme (« le bouton n'apparaît pas ») n'a rien à voir avec la cause.
 * Exposé par GET /api/admin/me pour que le panel puisse l'expliquer.
 */
export const IS_SUPER_ADMIN_CONFIGURED = Boolean(process.env.SUPER_ADMIN_ID);

if (!IS_SUPER_ADMIN_CONFIGURED) {
    console.warn(
        '[ADMIN] SUPER_ADMIN_ID n\'est pas défini : aucun compte ne pourra attribuer le rôle ' +
        'administrateur ni bannir un administrateur. Renseignez l\'identifiant du compte ' +
        'administrateur principal dans .env, puis redémarrez l\'API.'
    );
}
