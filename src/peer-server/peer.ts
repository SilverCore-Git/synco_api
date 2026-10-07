import { PeerServer } from "peer";
import { prisma } from "@/lib/prisma.js";
import { verifyPeerTicket } from "@/utils/peerTicket.js";

const isProxied = process.env.PEER_IS_PROXIED?.toLowerCase() === 'true';
const port = Number(process.env.PEER_PORT || 9001);

const peerServer = PeerServer({ 
    port: port, 
    path: '/webrtc',
    key: process.env.PEER_PUBLISHABLE_KEY || 'peerjs',
    // allow_discovery exposait GET /<key>/peers — la liste de tous les pairs
    // connectés, donc des utilisateurs en ligne — sans aucune authentification,
    // la `key` étant publiable par définition. Aucun usage côté synco_app : les
    // identifiants de pairs transitent par la signalisation Socket.IO, déjà
    // authentifiée (audit P21).
    allow_discovery: false,
    proxied: isProxied
});

// Un id de pair appartient à son utilisateur : son `sub` (appels), ou
// `<sub>-meet` / `<OrgMember.id>-meet` (sessions éphémères). Tout le reste
// est refusé (synco_app audit FC6 §4).
async function ownsPeerId(sub: string, id: string): Promise<boolean> {
    if (id === sub || id === `${sub}-meet`) return true;
    if (!id.endsWith('-meet')) return false;
    const member = await prisma.orgMember.findFirst({ where: { id: id.slice(0, -'-meet'.length), userId: sub }, select: { id: true } });
    return !!member;
}

peerServer.on('connection', (client) => {
    const sub = verifyPeerTicket(client.getToken());
    const id = client.getId();
    void (async () => {
        if (!sub || !(await ownsPeerId(sub, id))) {
            console.warn('[PeerServer] Enregistrement refusé pour l\'id', id);
            client.getSocket()?.close();
            return;
        }
        console.log('[PeerServer] Client connecté : ', id);
    })().catch(() => client.getSocket()?.close());
});

peerServer.on('disconnect', (client) => {
    console.log('[PeerServer] Client déconnecté : ', client.getId());
});

peerServer.on('error', (error) => {
    console.error('[PeerServer] Erreur:', error);
});

console.log(`🚀 PeerJS server started on port ${port} (proxied: ${isProxied})`);