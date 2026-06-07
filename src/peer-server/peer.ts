import { PeerServer } from "peer";

const isProxied = process.env.PEER_IS_PROXIED?.toLowerCase() === 'true';
const port = Number(process.env.PEER_PORT || 9001);

const peerServer = PeerServer({ 
    port: port, 
    path: '/webrtc',
    key: process.env.PEER_PUBLISHABLE_KEY || 'peerjs',
    allow_discovery: true,
    proxied: isProxied
});

peerServer.on('connection', (client) => {
    console.log('[PeerServer] Client connecté : ', client.getId());
});

peerServer.on('disconnect', (client) => {
    console.log('[PeerServer] Client déconnecté : ', client.getId());
});

peerServer.on('error', (error) => {
    console.error('[PeerServer] Erreur:', error);
});

console.log(`🚀 PeerJS server started on port ${port} (proxied: ${isProxied})`);