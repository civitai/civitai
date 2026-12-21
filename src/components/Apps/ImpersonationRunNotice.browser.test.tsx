import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { SessionProvider } from '~/providers/SessionProvider';
import type { Session } from '~/types/session';
import { ImpersonationRunNotice } from './ImpersonationRunNotice';

/**
 * A moderator viewing the site as a user must see it on the run page: without the notice they
 * would take the app's view for their own.
 */
const USER = { id: 4242, username: 'viewed-user' };

function renderWith(session: Session) {
  return renderWithProviders(
    <SessionProvider session={session} refetchOnWindowFocus={false}>
      <ImpersonationRunNotice />
    </SessionProvider>,
    { user: USER }
  );
}

describe('ImpersonationRunNotice', () => {
  test('shows whose view it is while the session is impersonated', async () => {
    await renderWith({ user: USER, impersonatedBy: 5 } as unknown as Session);
    await expect
      .element(page.getByTestId('apps-run-impersonation-notice'))
      .toHaveTextContent(
        "Viewing as viewed-user — the app can't post for them, and can't write or spend unless you granted it a budget."
      );
  });

  test('is absent on the user’s own session', async () => {
    await renderWith({ user: USER } as unknown as Session);
    await expect.element(page.getByText('Viewing as')).not.toBeInTheDocument();
  });
});
