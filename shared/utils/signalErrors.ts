export type SignalErrorLike = { message?: string; code?: string };

/** The server's message; the mobile API client puts the HTTP status in front of it. */
export const errorDetail = (err: unknown, fallback: string): string =>
  (err as SignalErrorLike | null)?.message?.replace(/^\d{3}: /, '') || fallback;
