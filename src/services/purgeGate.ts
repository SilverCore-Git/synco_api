/**
 * Garde de lot (R1) : une purge enveloppée par le moteur l'appelle AVANT chaque lot ; `false` = elle s'arrête
 * (échéance de 60 s dépassée, ou bail perdu). Facultative : sans elle, la purge se comporte comme avant.
 */
export type BatchGate = () => boolean | Promise<boolean>;
