export type ServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string };

export const ok = <T>(data: T): ServiceResult<T> => ({ ok: true, data });
export const fail = (status: number, error: string): ServiceResult<never> => ({ ok: false, status, error });
