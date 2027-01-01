import type { ReactNode } from 'react';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';

/** The app-level context components read, with no settings seeded. Render inside a scripted tRPC network. */
export function TestApp({ children }: { children: ReactNode }) {
  return (
    <AppProvider
      seed={1}
      canIndex={false}
      domain="blue"
      host="civitai.com"
      serverDomains={
        {
          blue: { primary: 'civitai.com', aliases: [] },
          red: { primary: 'civitai.red', aliases: [] },
          green: { primary: 'civitai.green', aliases: [] },
        } as never
      }
      availableOAuthProviders={[]}
      verifiedBot={null}
      isAuthed={false}
      settings={undefined as never}
      liveNow={false}
    >
      <SignalProvider>
        <BrowserSettingsProvider>{children}</BrowserSettingsProvider>
      </SignalProvider>
    </AppProvider>
  );
}
