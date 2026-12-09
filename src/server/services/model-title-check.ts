import type { ModelMeta } from '~/server/schema/model.schema';
import { getServerProfanityFilter } from '~/server/services/profanity-list.service';

/** A title the managed list cleared, and which version of the list did. */
export type TitleCheck = { list: string } | null;

/**
 * Only the managed list clears a title. 'shipped' is also what an unreachable flag service yields,
 * so it cannot tell a flag turned off from an outage.
 */
export async function readTitleCheck(name: string): Promise<TitleCheck> {
  try {
    const { filter, version } = await getServerProfanityFilter();
    if (!version) return null;
    const evaluation = filter.evaluateContent(name);
    return evaluation.shouldMarkNSFW || evaluation.metrics.matchCount > 0
      ? null
      : { list: version };
  } catch {
    return null;
  }
}

/**
 * The version of the managed list in force now, or null when it is not the managed list: a stamp
 * from any other version, or any stamp while this is null, holds the title back.
 */
export async function readTitleListVersion(): Promise<string | null> {
  try {
    return (await getServerProfanityFilter()).version ?? null;
  } catch {
    return null;
  }
}

/**
 * `meta` with the title stamp for exactly `name`: a clean check records it, anything else drops
 * whatever stamp was there, so a retitle never carries one over.
 */
export function withTitleStamp<T extends ModelMeta>(
  meta: T,
  name: string,
  check: TitleCheck,
  now = new Date()
): T {
  const { comTitleChecked: _previous, ...rest } = meta;
  return check
    ? ({ ...rest, comTitleChecked: { name, list: check.list, at: now.toISOString() } } as T)
    : (rest as T);
}
