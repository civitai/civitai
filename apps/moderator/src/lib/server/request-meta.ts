export const NO_STORE = { 'cache-control': 'no-store' };

/** The caller's own `X-Caller` label, for the credential-presented log only; it proves nothing. */
export const callerLabel = (request: Request) =>
  request.headers.get('x-caller')?.trim().slice(0, 64) || undefined;

// getClientAddress throws when the adapter can't resolve an address — guard it.
export function clientAddress(getClientAddress: () => string): string | undefined {
  try {
    return getClientAddress() || undefined;
  } catch {
    return undefined;
  }
}

export function getActorMeta(event: { request: Request; getClientAddress: () => string }): {
  ip?: string;
  userAgent?: string;
} {
  return {
    ip: clientAddress(event.getClientAddress),
    userAgent: event.request.headers.get('user-agent') ?? undefined,
  };
}
