import * as apn from '@parse/node-apn';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;

const requiredEnvVars = ['APNS_TEAM_ID', 'APNS_KEY_ID', 'APNS_AUTH_KEY_PATH'];

for (const varName of requiredEnvVars) {
  if (!env[varName]) {
    console.warn(`[APNS] Missing environment variable: ${varName}. APNS notifications will not work.`);
  }
}

let apnProvider: apn.Provider | null = null;

export function getAPNProvider(): apn.Provider | null {
  if (!env.APNS_TEAM_ID || !env.APNS_KEY_ID || !env.APNS_AUTH_KEY_PATH) {
    console.warn('[APNS] APNS is not configured. Check your environment variables.');
    return null;
  }

  if (!apnProvider) {
    try {
      const authKeyPath = join(process.cwd(), env.APNS_AUTH_KEY_PATH);
      const authKey = readFileSync(authKeyPath);

      const service = new apn.Provider({
        token: {
          key: authKey,
          keyId: env.APNS_KEY_ID,
          teamId: env.APNS_TEAM_ID,
        },
        production: env.NODE_ENV === 'production',
      });

      apnProvider = service;

      service.on('error', (err: Error) => {
        console.error('[APNS] Provider error:', err);
      });

      service.on('timeout', () => {
        console.warn('[APNS] Connection timeout');
      });

    } catch (error) {
      console.error('[APNS] Failed to initialize APNS provider:', error);
      return null;
    }
  }

  return apnProvider;
}

export function resetAPNProvider(): void {
  apnProvider = null;
}

export function isAPNSConfigured(): boolean {
  return !!(env.APNS_TEAM_ID && env.APNS_KEY_ID && env.APNS_AUTH_KEY_PATH);
}

export function getAPNSTopic(): string {
  return env.APNS_BUNDLE_ID || 'com.synco.app';
}
