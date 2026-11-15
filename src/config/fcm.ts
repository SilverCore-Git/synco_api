// Imports modulaires : `import admin from 'firebase-admin'` n'a pas d'export par défaut une fois
// bundlé par `bun build --format=esm` (admin.credential valait undefined en prod, aucun push ne partait).
import { cert, deleteApp, initializeApp, type App, type AppOptions } from 'firebase-admin/app';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';

// Vérifier que les variables d'environnement sont définies
const requiredEnvVars = [
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY'
];

for (const varName of requiredEnvVars) {
  if (!process.env[varName]) {
    console.warn(`[FCM] Missing environment variable: ${varName}. FCM notifications will not work.`);
  }
}

// Configuration Firebase Admin
function getFirebaseConfig(): AppOptions {
  return {
    credential: cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      // Remplacer les \n par des sauts de ligne réels
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n')
    }),
    databaseURL: process.env.FIREBASE_DATABASE_URL
  };
}

// Singleton pour l'application Firebase
let firebaseApp: App | null = null;

export function getFirebaseApp(): App | null {
  if (!process.env.FIREBASE_PROJECT_ID || !process.env.FIREBASE_CLIENT_EMAIL || !process.env.FIREBASE_PRIVATE_KEY) {
    console.warn('[FCM] Firebase is not configured. Check your environment variables.');
    return null;
  }

  if (!firebaseApp) {
    try {
      firebaseApp = initializeApp(getFirebaseConfig());
      console.log('[FCM] Firebase Admin initialized successfully');
    } catch (error) {
      console.error('[FCM] Failed to initialize Firebase Admin:', error);
      return null;
    }
  }
  return firebaseApp;
}

export function getFirebaseMessaging(): Messaging | null {
  const app = getFirebaseApp();
  return app ? getMessaging(app) : null;
}

// Pour les tests : réinitialiser l'application
export function resetFirebaseApp(): void {
  if (firebaseApp) {
    const app = firebaseApp;
    firebaseApp = null;
    deleteApp(app)
      .then(() => console.log('[FCM] Firebase Admin app deleted'))
      .catch((error) => console.error('[FCM] Error deleting Firebase app:', error));
  }
}

export function isFCMConfigured(): boolean {
  return !!(process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY);
}
