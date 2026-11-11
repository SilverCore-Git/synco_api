import { io } from '@/websocket/ws.js';

/**
 * Diffusion en temps réel des modules d'une organisation.
 *
 * Deux sources : les réglages de l'organisation (PATCH /api/orgs/:orgId, qui
 * active ou désactive un module) et le panel admin (PATCH
 * /api/admin/organizations/:id, qui autorise ou retire une fonctionnalité).
 * Dans les deux cas, chaque membre connecté reçoit l'état complet et l'app
 * fait apparaître ou disparaître le module sans recharger.
 *
 * La room `org:` est rejointe par chaque membre dès la connexion (ws.ts).
 * activeModules ne contient aucun secret : les clés des fournisseurs IA sont
 * dans une colonne chiffrée à part, et GET /api/orgs/:orgId renvoie déjà cet
 * objet à tous les membres.
 */
export function emitOrgModulesUpdated(orgId: string, features: unknown, activeModules: unknown): void {
    let modules: unknown = activeModules;
    if (typeof modules === 'string') {
        try { modules = JSON.parse(modules); } catch { modules = {}; }
    }

    io.to(`org:${orgId}`).emit('org:modules-updated', {
        orgId,
        features: Array.isArray(features) ? features : [],
        activeModules: modules && typeof modules === 'object' ? modules : {},
    });
}
