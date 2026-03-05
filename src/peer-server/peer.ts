import { PeerServer } from "peer";

const peerServer = PeerServer({ 
    port: process.env.PEER_PORT, 
    path: '/webrtc',
    key: process.env.PEER_PUBLISHABLE_KEY,
    allow_discovery: false ,
    proxied: process.env.PEER_IS_PROXIED == 'True'
});

peerServer.on('connection', (client) => {
    console.log('Client connecté au serveur Peer : ', client.getId());
});

peerServer.on('disconnect', (client) => {
    console.log('Client déconnecté du serveur Peer : ', client.getId());
});

console.log('PeerJS server started on port ' + process.env.PEER_PORT);