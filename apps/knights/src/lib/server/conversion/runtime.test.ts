import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredSettings } from '../settings/stored';

const stored = vi.hoisted(() => ({ current: {} as StoredSettings }));
vi.mock('../settings/runtime', () => ({ storedSettings: async () => stored.current }));

import { conversionEnabled, shopEnabled } from './runtime';

describe.each([
  ['KNIGHTS_CONVERSION_DISABLED', 'conversionDisabled', conversionEnabled],
  ['KNIGHTS_SHOP_DISABLED', 'shopDisabled', shopEnabled],
] as const)('the %s kill switch', (name, field, enabled) => {
  beforeEach(() => (stored.current = {}));
  afterEach(() => delete process.env[name]);

  it('is on when nothing is stored', async () => {
    expect(await enabled()).toBe(true);
  });

  it('follows the switch saved on the moderator page, either way', async () => {
    stored.current = { [field]: true };
    expect(await enabled()).toBe(false);
    stored.current = { [field]: false };
    expect(await enabled()).toBe(true);
  });

  it(`ignores ${name}`, async () => {
    process.env[name] = 'true';
    expect(await enabled()).toBe(true);
  });
});
