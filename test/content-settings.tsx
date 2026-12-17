import React, { useState } from 'react';
import type * as SettingsModule from '~/providers/BrowserSettingsProvider';

/**
 * The viewer's content settings, which the app provides above every page (`BrowserSettingsProvider`)
 * and components such as `UserAvatar` read. Loaded in a `beforeAll`, after the test file's
 * `vi.mock`s: a file that mocks the settings module without these exports renders without them.
 */
let settings: Pick<typeof SettingsModule, 'Context' | 'createContentSettingsStore'> | undefined;

export async function loadContentSettings() {
  try {
    const { Context, createContentSettingsStore } = await import(
      '~/providers/BrowserSettingsProvider'
    );
    // A mock can leave either export undefined.
    settings =
      Context && typeof createContentSettingsStore === 'function'
        ? { Context, createContentSettingsStore }
        : undefined;
  } catch (error) {
    // Vitest throws on access to an export a mock leaves out; anything else is a real failure.
    if (!/No ".+" export is defined on the .+ mock/.test(String(error))) throw error;
    settings = undefined;
  }
}

export function ContentSettings({ children }: { children: React.ReactNode }) {
  // One store per render, so a setting changed in one test never reaches the next.
  const [store] = useState(() =>
    settings?.createContentSettingsStore({ autoplayGifs: false } as Parameters<
      typeof SettingsModule.createContentSettingsStore
    >[0])
  );
  if (!settings || !store) return <>{children}</>;
  return <settings.Context.Provider value={store}>{children}</settings.Context.Provider>;
}
