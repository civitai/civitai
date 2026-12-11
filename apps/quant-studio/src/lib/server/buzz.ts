import { createBuzzClient, type BuzzClient } from '@civitai/buzz';
import { env } from '$env/dynamic/private';

let client: BuzzClient | undefined;

function getBuzz(): BuzzClient {
  if (!client) client = createBuzzClient({ endpoint: env.BUZZ_ENDPOINT });
  return client;
}

/** The user's spendable Buzz for the header, or null on any failure (the header then omits it). */
export async function getSpendableBuzz(
  userId: number
): Promise<{ yellow: number; blue: number } | null> {
  try {
    const accounts = await getBuzz().getUserAccounts(userId, ['yellow', 'blue'], {
      timeoutMs: 1_500,
      retries: 0,
    });
    const yellow = accounts['User'] ?? accounts['user'] ?? accounts['yellow'] ?? 0;
    const blue = accounts['Generation'] ?? accounts['generation'] ?? accounts['blue'] ?? 0;
    return { yellow, blue };
  } catch {
    return null;
  }
}
