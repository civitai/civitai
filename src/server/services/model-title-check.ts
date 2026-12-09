import type { ModelMeta } from '~/server/schema/model.schema';
import { getServerProfanityFilter } from '~/server/services/profanity-list.service';

export type TitleVerdict = 'clean' | 'unchecked';

/**
 * Only the managed list clears a title. 'shipped' is also what an unreachable flag service yields,
 * so it cannot tell a flag turned off from an outage, and a stamp is never re-read.
 */
export async function readTitleVerdict(name: string): Promise<TitleVerdict> {
  try {
    const { filter, source } = await getServerProfanityFilter();
    if (source !== 'managed') return 'unchecked';
    const evaluation = filter.evaluateContent(name);
    return evaluation.shouldMarkNSFW || evaluation.metrics.matchCount > 0 ? 'unchecked' : 'clean';
  } catch {
    return 'unchecked';
  }
}

/**
 * `meta` with the title stamp for exactly `name`: a clean verdict records it, anything else drops
 * whatever stamp was there. The stamp is keyed to the text, so a retitle never carries one over.
 */
export function withTitleStamp<T extends ModelMeta>(
  meta: T,
  name: string,
  verdict: TitleVerdict,
  now = new Date()
): T {
  const { comTitleChecked: _previous, ...rest } = meta;
  return verdict === 'clean'
    ? ({ ...rest, comTitleChecked: { name, at: now.toISOString() } } as T)
    : (rest as T);
}
