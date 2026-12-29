// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type * as AppProviderModule from '~/providers/AppProvider';
import type * as DomainColorModule from '~/hooks/useDomainColor';
import type * as IsClientModule from '~/providers/IsClientProvider';
import type * as CurrentUserModule from '~/hooks/useCurrentUser';
import type * as TrpcModule from '~/utils/trpc';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

const announcement = { id: 11, title: 'Hello', startsAt: new Date(), metadata: {} };

vi.mock('~/providers/AppProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AppProviderModule>()),
  useAppContext: () => ({}),
}));
vi.mock('~/hooks/useDomainColor', async (importOriginal) => ({
  ...(await importOriginal<typeof DomainColorModule>()),
  useDomainColor: () => 'green',
}));
vi.mock('~/providers/IsClientProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof IsClientModule>()),
  useIsClient: () => true,
}));
vi.mock('~/hooks/useCurrentUser', async (importOriginal) => ({
  ...(await importOriginal<typeof CurrentUserModule>()),
  useCurrentUser: () => ({ id: 1 }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({
    'announcement.getAnnouncements': {
      useQuery: () => ({ data: [announcement], isLoading: false }),
    },
    'user.getNotificationSettings': {
      useQuery: () => ({ data: [{ type: 'site-announcement' }], isLoading: false }),
    },
  }),
}));

import { useGetAnnouncements } from '~/components/Announcements/announcements.utils';
import { useNotificationAreaAnnouncements } from '~/components/Notifications/notifications.utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('with "Site announcements" off the homepage still has them while the notification area has none', () => {
  let homepage: number[] = [];
  let area: number[] = [];
  function Probe() {
    homepage = useGetAnnouncements().data.map((x) => x.id);
    area = useNotificationAreaAnnouncements().data.map((x) => x.id);
    return null;
  }
  act(() => {
    createRoot(document.createElement('div')).render(createElement(Probe));
  });
  expect(homepage).toEqual([11]);
  expect(area).toEqual([]);
});
