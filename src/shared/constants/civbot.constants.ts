/** The daily Buzz limit CivBot's consent starts with; the user can change it under connected apps. */
export const CIVBOT_DAILY_BUZZ_CAP = 1000;

/** `<civitai-chat>` refuses to start without `ai:write:budgeted`; every OAuth token also carries `UserRead`. */
export const CIVBOT_SCOPES = ['ai:write:budgeted'] as const;

const CHAT_TOKEN_SCOPES: ReadonlySet<string> = new Set([...CIVBOT_SCOPES, 'user:read:self']);

/** Nothing can widen the chat's token mid-session, so a scope it does not already hold is refused. */
export function civBotHoldsScopes(scopes: readonly string[]): boolean {
  return scopes.every((scope) => CHAT_TOKEN_SCOPES.has(scope));
}

export const CIVBOT_TOKEN_ROUTE = '/api/assistant/token';
