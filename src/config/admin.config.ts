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
