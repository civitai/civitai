/** The user-agent test shared by the server's `isMobileUserAgent` and the client's `isMobileDevice`, kept in one place so both guess the same device class. */
export const MOBILE_USER_AGENT_PATTERN = /Mobi|Android/i;

export function isMobileUserAgent(userAgent: string | undefined) {
  return !!userAgent && MOBILE_USER_AGENT_PATTERN.test(userAgent);
}

/**
 * A phone's user agent: one naming "Mobi" (iPhone and Android phones; Android tablets omit it).
 * Narrower than `isMobileUserAgent`, which also matches Android tablets. The profile layout seeds
 * its phone layout from this (`profileLayoutSeedProps`), so the bot cache keys on it too.
 */
export const PHONE_USER_AGENT_PATTERN = /Mobi/i;

export function isPhoneUserAgent(userAgent: string | undefined) {
  return !!userAgent && PHONE_USER_AGENT_PATTERN.test(userAgent);
}
