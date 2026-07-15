const https = require('https');

async function getToken() {
    const params = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: 'silverteams_api_dev',
        client_secret: 'JyyeLuHNOIx3IrcIyMmzLUjS5ULhc8bG',
    });

    return new Promise((resolve, reject) => {
        const postData = params.toString();
        const req = https.request({
            hostname: 'auth.silvercore.fr',
            path: '/realms/Synco/protocol/openid-connect/token',
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(postData),
            },
        }, (res) => {
            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => {
                const json = JSON.parse(data);
                json.access_token ? resolve(json.access_token) : reject(json.error_description);
            });
        });
        req.on('error', reject);
        req.write(postData);
        req.end();
    });
}

async function main() {
    try {
        console.log("Getting token...");
        const token = await getToken();
        console.log("Token obtained.");

        const payload = {
            content: "✅ Test du webhook depuis Synco",
            username: "Test Bot"
        };
        
        // The user said: cmrcdimgb000r3isy8j8wsliq
        const webhookId = 'cmrcdimgb000r3isy8j8wsliq';

        console.log(`Calling test endpoint for webhook ${webhookId}...`);
        
        // Need to use https with rejectUnauthorized: false if local https is self-signed
        const fetch = (...args) => import('node-fetch').then(({default: fetch}) => fetch(...args)).catch(err => {
            // Node 18+ has global fetch
            return global.fetch(...args);
        });
        
        // Let's use standard https module to bypass cert issues
        const req = https.request({
            hostname: 'localhost',
            port: 9000,
            path: `/api/webhooks/${webhookId}/test`,
            method: 'POST',
            rejectUnauthorized: false,
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            }
        }, (res) => {
            console.log(`STATUS: ${res.statusCode}`);
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                console.log("RESPONSE BODY:", data);
            });
        });
        
        req.on('error', (e) => {
            console.error(`Request error: ${e.message}`);
        });
        
        req.write(JSON.stringify(payload));
        req.end();

    } catch (e) {
        console.error("Error:", e);
    }
}

module.exports = { getToken };

if (require.main === module) {
    main();
}
