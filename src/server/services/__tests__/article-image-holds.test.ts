import { describe, expect, it, vi } from 'vitest';
import { getBodyUrlsWithRows, MAX_BODY_KEY_LOOKUPS } from '~/server/services/article-image-holds';

const key = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

/** The image table by url, filtered as Prisma would. */
function imageDb(urls: string[]) {
  const findMany = vi.fn(async ({ where }: { where: { url: { in: string[] } } }) =>
    urls.filter((url) => where.url.in.includes(url)).map((url) => ({ url }))
  );
  return { db: { image: { findMany } } as never, findMany };
}

describe('getBodyUrlsWithRows', () => {
  it('returns the unlinked keys that have a row, however the body spells them', async () => {
    const { db } = imageDb([key(1), key(2), key(3)]);
    const body =
      `<img src="https://image.civitai.com/x/${key(1)}/a.jpeg">` +
      `<img src="https://image.civitai.com/x/${key(2).slice(0, 20)}\n${key(2).slice(20)}/a.jpeg">` +
      `<img src="https://image.civitai.com/x/${key(3)}/a.jpeg">` +
      `<img src="https://image.civitai.com/x/${key(4)}/a.jpeg">`;

    expect(await getBodyUrlsWithRows([body], [key(3)], db)).toEqual(new Set([key(1), key(2)]));
  });

  it('🔴 withholds every unlinked key of a body naming too many, without a lookup', async () => {
    const { db, findMany } = imageDb([]);
    const keys = Array.from({ length: MAX_BODY_KEY_LOOKUPS + 1 }, (_, i) => key(i + 1));
    expect(keys.length).toBeGreaterThan(1);

    const withheld = await getBodyUrlsWithRows([keys.join(' ')], [], db);

    expect(withheld.size).toBe(keys.length);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('looks up the keys of many bodies a bounded number at a time', async () => {
    const keys = Array.from({ length: MAX_BODY_KEY_LOOKUPS * 2 }, (_, i) => key(i + 1));
    const { db, findMany } = imageDb(keys);
    const bodies = [keys.slice(0, MAX_BODY_KEY_LOOKUPS), keys.slice(MAX_BODY_KEY_LOOKUPS)];

    const withheld = await getBodyUrlsWithRows(
      bodies.map((body) => body.join(' ')),
      [],
      db
    );

    expect(withheld.size).toBe(keys.length);
    for (const [{ where }] of findMany.mock.calls)
      expect(where.url.in.length).toBeLessThanOrEqual(MAX_BODY_KEY_LOOKUPS);
  });
});
