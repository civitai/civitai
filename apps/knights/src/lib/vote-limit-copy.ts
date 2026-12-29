// The caps themselves are never shown: vote pacing is not described to players (see apps/knights/CLAUDE.md).
const NAMES: Record<number, string> = {
  60: 'per-minute vote limit',
  3600: 'hourly vote limit',
  86400: 'daily vote limit',
};

/** The limit as players read it ("the daily vote limit"); null when the window that set the pause is unknown. */
export function limitPhrase(windowSeconds: number | null): string | null {
  if (!windowSeconds) return null;
  return `the ${NAMES[windowSeconds] ?? 'vote limit'}`;
}

/** Why voting is paused. Only the minute limit means rushing; the longer ones can be reached at a careful pace. */
export function pauseReason(windowSeconds: number | null): string {
  if (windowSeconds === 60)
    return "You're judging very quickly. Take a moment with each image; the queue will wait.";
  const reached = limitPhrase(windowSeconds) ?? "the Order's pace limit";
  return `You reached ${reached}. It says nothing about your accuracy. Rest a little; the queue will wait.`;
}

/** The answer to a vote refused for pace. */
export function limitedMessage(windowSeconds: number | null): string {
  if (windowSeconds === 60) return pauseReason(windowSeconds);
  const phrase = limitPhrase(windowSeconds);
  return phrase
    ? `You reached ${phrase}. Voting reopens when the countdown ends.`
    : 'You are judging too quickly. Rest a little.';
}
