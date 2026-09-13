import crypto from 'crypto';

// Comparaison à temps constant pour éviter qu'un attaquant ne déduise un
// secret caractère par caractère via le temps de réponse. Partagé entre
// l'auth webhook (cf. audit MED-A) et le déverrouillage PIN v3.
export function safeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // timingSafeEqual exige des buffers de même longueur ; comparer contre
    // lui-même pour garder un temps constant plutôt que de fuiter la longueur.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}
