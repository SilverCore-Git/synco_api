import crypto from 'node:crypto';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { prisma } from '@/lib/prisma.js';
import { encryptOAuthSecret, generateWebhookToken } from '@/utils/googleCalendarCrypto.js';
import { ok, fail, type ServiceResult } from '@/services/ai/serviceResult.js';
import { safeEquals } from '@/utils/safeCompare.js';

const CLIENT_ID = process.env.GOOGLE_CALENDAR_CLIENT_ID || '';
const CLIENT_SECRET = process.env.GOOGLE_CALENDAR_CLIENT_SECRET || '';
const API_PUBLIC_URL = process.env.API_PUBLIC_URL || '';

// URL fixe (pas de :orgId dans le chemin) : c'est l'exigence Google — le
// redirect_uri doit correspondre EXACTEMENT à celui enregistré dans la
// console Google Cloud, donc il ne peut pas varier par organisation. Le
// contexte org/utilisateur voyage dans `state`, pas dans l'URL.
export const GOOGLE_OAUTH_REDIRECT_PATH = '/api/integrations/google-calendar/oauth-callback';

// Scope minimal : gestion des événements uniquement (pas d'accès à la liste
// des calendriers ni aux autres données du compte Google). `openid`/`email`
// servent uniquement à afficher quel compte est connecté dans l'UI.
const SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'openid', 'email'];

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function base64url(input: Buffer): string {
    return input.toString('base64url');
}

function assertConfigured(): void {
    if (!CLIENT_ID || !CLIENT_SECRET || !API_PUBLIC_URL) {
        throw new Error(
            'GOOGLE_CALENDAR_CLIENT_ID, GOOGLE_CALENDAR_CLIENT_SECRET et API_PUBLIC_URL doivent être configurés — voir .env.example.'
        );
    }
}

export function newOAuth2Client() {
    assertConfigured();
    return new OAuth2Client(CLIENT_ID, CLIENT_SECRET, `${API_PUBLIC_URL}${GOOGLE_OAUTH_REDIRECT_PATH}`);
}

export interface AuthUrlResult {
    url: string;
    // Nonce brut, jamais stocké tel quel (seul son sha256 l'est côté state) :
    // à poser dans un cookie httpOnly par l'appelant (audit QI6).
    nonce: string;
}

export async function buildAuthUrl(userId: string, orgId: string): Promise<AuthUrlResult> {
    const client = newOAuth2Client();

    const codeVerifier = base64url(crypto.randomBytes(32));
    const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());

    const nonce = base64url(crypto.randomBytes(32));
    const nonceHash = crypto.createHash('sha256').update(nonce).digest('hex');

    const state = await prisma.externalCalendarOAuthState.create({
        data: {
            userId,
            organizationId: orgId,
            provider: 'GOOGLE',
            codeVerifier,
            nonceHash,
            expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS)
        }
    });

    const url = client.generateAuthUrl({
        access_type: 'offline',
        // Force le consentement à chaque connexion : sans ça Google ne
        // renvoie un refresh_token qu'à la toute première autorisation
        // jamais donnée par ce compte, ce qui casserait une reconnexion
        // après déconnexion/révocation.
        prompt: 'consent',
        scope: SCOPES,
        state: state.id,
        code_challenge: codeChallenge,
        code_challenge_method: CodeChallengeMethod.S256
    });

    return { url, nonce };
}

export interface OAuthCallbackResult {
    orgId: string;
    connectionId: string;
}

export async function handleOAuthCallback(code: string, stateId: string, nonce: string | undefined): Promise<ServiceResult<OAuthCallbackResult>> {
    const state = await prisma.externalCalendarOAuthState.findUnique({ where: { id: stateId } });
    // Usage unique : supprimée qu'on la trouve valide ou non, jamais rejouable.
    if (state) await prisma.externalCalendarOAuthState.delete({ where: { id: stateId } }).catch(() => {});

    if (!state || state.expiresAt < new Date()) {
        return fail(400, 'Session de connexion Google expirée ou invalide, merci de réessayer.');
    }

    // Le `state` lie l'autorisation à l'utilisateur Synco qui a démarré le
    // flux, pas au navigateur qui le termine : sans ce nonce, quiconque
    // ouvre l'URL de consentement générée pour un autre utilisateur (reçue
    // par exemple via un lien « reconnecte ton agenda ») lie son propre
    // compte Google à celui de la victime (audit QI6).
    const nonceHash = nonce ? crypto.createHash('sha256').update(nonce).digest('hex') : '';
    if (!nonce || !safeEquals(nonceHash, state.nonceHash)) {
        return fail(400, 'Session de connexion invalide — merci de relancer la connexion depuis Synco.');
    }

    const client = newOAuth2Client();
    let tokens;
    try {
        ({ tokens } = await client.getToken({ code, codeVerifier: state.codeVerifier }));
    } catch {
        return fail(502, "Échec de l'échange du code d'autorisation avec Google.");
    }

    if (!tokens.access_token || !tokens.refresh_token || !tokens.expiry_date) {
        return fail(
            502,
            "Google n'a pas renvoyé les jetons attendus (refresh token manquant) — reconnectez le calendrier."
        );
    }

    client.setCredentials(tokens);
    let email: string | null | undefined;
    try {
        // Appel direct à l'endpoint userinfo (celui qu'utilisait
        // google.oauth2('v2')) : évite d'embarquer tout `googleapis`.
        const profile = await client.request<{ email?: string | null }>({ url: 'https://www.googleapis.com/oauth2/v2/userinfo' });
        email = profile.data.email;
    } catch {
        return fail(502, "Impossible de récupérer l'adresse du compte Google connecté.");
    }
    if (!email) return fail(502, "Impossible de récupérer l'adresse du compte Google connecté.");

    const accessToken = encryptOAuthSecret(tokens.access_token);
    const refreshToken = encryptOAuthSecret(tokens.refresh_token);

    const connection = await prisma.externalCalendarConnection.upsert({
        where: {
            userId_organizationId_provider_externalCalendarId: {
                userId: state.userId,
                organizationId: state.organizationId,
                provider: 'GOOGLE',
                externalCalendarId: 'primary'
            }
        },
        create: {
            userId: state.userId,
            organizationId: state.organizationId,
            provider: 'GOOGLE',
            externalAccountEmail: email,
            externalCalendarId: 'primary',
            label: email,
            accessTokenEncrypted: accessToken.ciphertext,
            accessTokenIv: accessToken.iv,
            refreshTokenEncrypted: refreshToken.ciphertext,
            refreshTokenIv: refreshToken.iv,
            tokenExpiresAt: new Date(tokens.expiry_date),
            scopes: SCOPES,
            webhookToken: generateWebhookToken(),
            status: 'ACTIVE'
        },
        update: {
            externalAccountEmail: email,
            accessTokenEncrypted: accessToken.ciphertext,
            accessTokenIv: accessToken.iv,
            refreshTokenEncrypted: refreshToken.ciphertext,
            refreshTokenIv: refreshToken.iv,
            tokenExpiresAt: new Date(tokens.expiry_date),
            scopes: SCOPES,
            status: 'ACTIVE',
            lastError: null,
            revokedAt: null,
            // Une reconnexion invalide l'ancien canal de sync : on repart
            // d'un pull complet plutôt que de rejouer un syncToken devenu
            // incohérent avec un éventuel nouvel accès révoqué entre-temps.
            syncToken: null,
            watchChannelId: null,
            watchResourceId: null,
            watchExpiresAt: null
        }
    });

    return ok({ orgId: state.organizationId, connectionId: connection.id });
}

export async function revokeConnection(client: OAuth2Client, refreshToken: string): Promise<void> {
    try {
        await client.revokeToken(refreshToken);
    } catch {
        // Le token peut déjà avoir été révoqué côté Google (ex: l'utilisateur
        // a retiré l'accès depuis myaccount.google.com) — la déconnexion côté
        // Synco doit réussir dans tous les cas, voir revokeExternalConnection().
    }
}
