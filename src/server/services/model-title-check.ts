import type { ModelMeta } from '~/server/schema/model.schema';
import { getServerProfanityFilter } from '~/server/services/profanity-list.service';

export type TitleVerdict = 'clean' | 'unchecked';

/**
 * The managed filter's reading of a model's title, as the save-time check reads a title. A match of
 * any kind, or a filter that is not the moderators' managed list, is `unchecked`: the title is then
 * not shown on civitai.com. Only the managed list clears a title. The shipped list is what the
 * service serves when the managed-list flag is off and also when the flag service cannot be
 * reached, and the two look alike, so it does not clear one; neither does a fallback or stale
 * copy. A stamp is not re-read. It never throws, so a filter failure cannot fail a save.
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
