import { describe, expect, it } from 'vitest';
import { navRegistry } from '~/components/HomeContentToggle/nav-registry';
import { resolveNavItems } from '~/components/HomeContentToggle/resolve-nav-items';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { navigationSettingsSchema } from '~/server/schema/user.schema';

/**
 * The sub nav's DEFAULT layout — what a user who never opens the customization modal sees.
 *
 * Both halves are pinned deliberately. A vector taken only at all-flags-on cannot see a gate that
 * stopped firing, and one taken only at all-off cannot see an item that stopped being gated.
 *
 * Arrays are literal on purpose. Deriving them from `navRegistry` would compare the registry to
 * itself and pin nothing — the point is that changing a `defaultPlacement` has to fail here and be
 * re-approved, because it changes the nav of every user who has not configured one.
 *
 * ⚠️ This is a snapshot of NEW behaviour, not a re-approval of old. No test covered
 * `filterHomeOptions` on `main` — there was nothing to diff against, and the draft that did run
 * against it was never committed, so a reader cannot check it. What WAS verified by hand against
 * `origin/main`'s `filterHomeOptions`: the all-flags-off vector is unchanged, and of the five
 * items that were `grouped` there (`posts`, `bounties`, `challenges`, `events`, `updates`) only
 * `bounties` became `more`.
 */

const allFlags = (value: boolean) =>
  new Proxy({} as FeatureAccess, { get: () => value }) as FeatureAccess;

const resolve = (features: FeatureAccess) =>
  resolveNavItems(navRegistry, { features, isAuthed: true });

describe('sub-nav default layout', () => {
  it('places every gate-passing item at its default with all flags on', () => {
    const { bar, more } = resolve(allFlags(true));

    expect(bar.map((e) => e.key)).toEqual([
      'home',
      'models',
      'images',
      'videos',
      'music',
      '3d-models',
      'hubs',
      'articles',
      'comics',
      // Gated on `features.crucible`, so it is absent from the all-flags-off vector below.
      'crucibles',
      'apps',
      'updates',
      'shop',
    ]);
    expect(more.map((e) => e.key)).toEqual(['storylines', 'bounties', 'challenges', 'services']);
  });

  /**
   * `posts` is absent because it defaults to `hidden`, not because a gate hides it — it carries
   * no gate at all now, so the modal can offer it to everyone. This matches what a user who never
   * touched account settings has always seen. The flag that used to surface it is deleted in this
   * change; anyone who had it on re-adds it from the modal.
   *
   * The four promoted user-menu destinations (leaderboard, auctions, vault, collections)
   * exist in the registry but default to hidden — the sub nav is an additional surface for them,
   * not a move, so they appear only once a user places them.
   */
  it('leaves posts and the promoted user-menu items out of the default layout', () => {
    const { bar, more } = resolve(allFlags(true));
    const placed = [...bar, ...more].map((e) => e.key);
    expect(placed).not.toContain('posts');
    expect(placed).not.toContain('leaderboard');
    expect(placed).not.toContain('auctions');
    expect(placed).not.toContain('vault');
    expect(placed).not.toContain('collections');
  });

  it('leaves only the ungated items with every flag off', () => {
    const { bar, more } = resolve(allFlags(false));
    expect(bar.map((e) => e.key)).toEqual([
      'home',
      'models',
      'images',
      'videos',
      'music',
      'updates',
    ]);
    expect(more).toEqual([]);
  });
});

/**
 * The `apps` pill's gate is the `appsNavLink` flag AND the `/apps` page's own SSR gate
 * (`hasAppsStoreAccess`), via `appsNavVisibility` — the same answer as the user-menu entry.
 * The all-on/all-off vectors above cannot tell its terms apart, so these isolate each one: a
 * re-inline to `!!features.appBlocks` (the exact historical defect this class of gate
 * shipped, #3907) leaves the whole default-layout suite above green while the external-only
 * and listings-only vectors here go red, and dropping either half of the AND turns the
 * store-only or the flag-only vector red.
 */
describe('the apps pill gate', () => {
  /** A feature vector answering true ONLY for the named flags, false for everything else. */
  const onlyFlags = (...names: string[]): FeatureAccess =>
    new Proxy({} as FeatureAccess, {
      get: (_target, key) => (names as readonly string[]).includes(key as string),
    }) as FeatureAccess;

  it('shows the pill for the EXTERNAL-ONLY cohort (appListingsPublicExternal + appsNavLink)', () => {
    const { bar, more } = resolve(onlyFlags('appsNavLink', 'appListingsPublicExternal'));
    // Every OTHER gated item is hidden on this vector (`shop`'s own `cosmeticShop` gate
    // among them), so the pill's presence here rides on NOTHING but its own gate —
    // exactly the discrimination the all-on vector cannot make.
    expect(bar.map((e) => e.key)).toEqual([
      'home',
      'models',
      'images',
      'videos',
      'music',
      'apps',
      'updates',
    ]);
    expect(more).toEqual([]);
  });

  it.each([['appListings'], ['appBlocks']])('shows the pill for %s + appsNavLink', (flag) => {
    const { bar } = resolve(onlyFlags('appsNavLink', flag));
    expect(bar.some((e) => e.key === 'apps')).toBe(true);
  });

  // 🔴 Store access no longer shows the pill by itself: the store can be wider than the
  // cohort that gets header links. Each store term is checked alone so a pill gated on
  // `hasAppsStoreAccess` only (the pre-flag gate) fails here.
  it.each([['appListings'], ['appBlocks'], ['appListingsPublicExternal']])(
    'hides the pill when %s is on WITHOUT appsNavLink',
    (flag) => {
      const { bar, more } = resolve(onlyFlags(flag));
      expect([...bar, ...more].some((e) => e.key === 'apps')).toBe(false);
    }
  );

  it('hides the pill for appsNavLink WITHOUT store access (no pill into the /apps 404)', () => {
    const { bar, more } = resolve(onlyFlags('appsNavLink'));
    expect([...bar, ...more].some((e) => e.key === 'apps')).toBe(false);
  });

  it('shows the pill for a signed-OUT store-flag holder — the gate is flags, not auth', () => {
    // Every OTHER vector passes isAuthed: true, so the mutant
    // `appsNavVisibility(features).marketplace && ctx.isAuthed` survives the rest of the battery.
    // /apps itself is anon-capable behind the flag (`resolveAppsPageAccess` F-E E1),
    // so a signed-OUT holder must keep the pill the day a segment widens to anon.
    const { bar } = resolveNavItems(navRegistry, {
      features: onlyFlags('appsNavLink', 'appListings'),
      isAuthed: false,
    });
    expect(bar.some((e) => e.key === 'apps')).toBe(true);
  });

  it('drops a PINNED pill once the viewer loses store access — gates run last over the config', () => {
    const { bar } = resolveNavItems(
      navRegistry,
      { features: onlyFlags(), isAuthed: true },
      { bar: ['home', 'apps', 'models'], more: [], hidden: [] }
    );
    // `images`, `videos`, `music` and `updates` carry no gate, so they render on this vector too;
    // `apps` is the one that disappears.
    //
    // `updates` SURFACES at index 1 — where the dropped `apps` was pinned — and that is the
    // anchoring rule doing its job, not a stray: an unplaced key anchors beside its REGISTRY
    // neighbour, so moving `apps` earlier in the registry drags the keys that follow it into
    // that slot too.
    //
    // The durable point: a registry REORDER changes the surviving ORDER here, not just which
    // key vanishes — which is exactly what this vector exists to pin.
    expect(bar.map((e) => e.key)).toEqual([
      'home',
      'updates',
      'models',
      'images',
      'videos',
      'music',
    ]);
  });
});

// The all-on and all-off vectors cannot tell `features.storylines` from any other flag.
describe('the storylines entry', () => {
  const flagsExcept = (...off: string[]): FeatureAccess =>
    new Proxy({} as FeatureAccess, {
      get: (_target, key) => !(off as readonly string[]).includes(key as string),
    }) as FeatureAccess;
  const onlyFlag = (on: string): FeatureAccess =>
    new Proxy({} as FeatureAccess, { get: (_target, key) => key === on }) as FeatureAccess;

  it('shows with its own flag alone, in More', () => {
    expect(resolve(onlyFlag('storylines')).more.map((e) => e.key)).toEqual(['storylines']);
  });

  it('hides with every flag but its own', () => {
    const { bar, more } = resolve(flagsExcept('storylines'));
    expect([...bar, ...more].map((e) => e.key)).not.toContain('storylines');
  });
});

// The /services page's own SSR gate is two flags; each must hide the entry on its own.
describe('the services entry', () => {
  const onlyFlags = (...names: string[]): FeatureAccess =>
    new Proxy({} as FeatureAccess, {
      get: (_target, key) => (names as readonly string[]).includes(key as string),
    }) as FeatureAccess;
  const placed = (features: FeatureAccess) => {
    const { bar, more } = resolve(features);
    return [...bar, ...more].map((e) => e.key);
  };

  it('lands in More when both of its flags are on', () => {
    expect(resolve(onlyFlags('creatorShop', 'creatorServices')).more.map((e) => e.key)).toEqual([
      'services',
    ]);
  });

  it.each([['creatorShop'], ['creatorServices']])('is left out with only %s on', (flag) => {
    expect(placed(onlyFlags(flag))).not.toContain('services');
  });

  it('honours a saved config that moved it to the bar', () => {
    const { bar, more } = resolveNavItems(
      navRegistry,
      { features: onlyFlags('creatorShop', 'creatorServices'), isAuthed: true },
      { bar: ['home', 'services', 'models'], more: [], hidden: [] }
    );
    expect(bar.map((e) => e.key).slice(0, 3)).toEqual(['home', 'services', 'models']);
    expect(more.map((e) => e.key)).not.toContain('services');
  });

  it('still validates a config saved before it existed, and places it in More', () => {
    const saved = {
      bar: ['home', 'models', 'images', 'videos', 'updates', 'shop'],
      more: ['storylines', 'bounties', 'challenges'],
      hidden: [],
    };
    const { more } = resolveNavItems(
      navRegistry,
      { features: allFlags(true), isAuthed: true },
      navigationSettingsSchema.parse(saved)
    );
    expect(more.map((e) => e.key)).toContain('services');
  });
});
