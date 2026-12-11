/**
 * Nombre maximal de membres d'une organisation (PC30, refonte Synco AI, décision du 2026-11-21).
 *
 * Compte une place par `OrgMember` et par invitation nominative (avec e-mail) en attente, non expirée et
 * non consommée. Un lien d'invitation réutilisable ne prend une place qu'au moment où il est accepté.
 *
 * Valeur unique côté API. RECOPIÉE DANS synco_app (à garder synchronisée) : le front lit aussi la limite
 * servie par `GET /api/orgs/:orgId` (`config.memberLimit`).
 */
export const ORG_MEMBER_LIMIT = 1000;
