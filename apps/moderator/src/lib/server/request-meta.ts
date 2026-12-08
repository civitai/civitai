export const NO_STORE = { 'cache-control': 'no-store' };

/** The caller's own `X-Caller` label, for the credential-presented log only; it proves nothing. */
export const callerLabel = (request: Request) =>
  request.headers.get('x-caller')?.trim().slice(0, 64) || undefined;

// getClientAddress throws when the adapter can't resolve an address — guard it.
export function getActorMeta(event: { request: Request; getClientAddress: () => string }): {
  ip?: string;
  userAgent?: string;
} {
  let ip: string | undefined;
  try {
    ip = event.getClientAddress();
  } catch {
    ip = undefined;
  }
  return { ip, userAgent: event.request.headers.get('user-agent') ?? undefined };
}
