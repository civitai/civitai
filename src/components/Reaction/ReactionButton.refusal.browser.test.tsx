import { Notifications, notifications } from '@mantine/notifications';
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { Reactions } from '~/components/Reaction/Reactions';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';

// Only the network is faked.

const REFUSAL = 'You are reacting too quickly.';

let wire: ReturnType<typeof installTrpcWire> | undefined;

afterEach(() => {
  wire?.restore();
  wire = undefined;
  // The notifications store outlives a test's render.
  notifications.clean();
});

function renderReactions(entityId: number, refuse: boolean) {
  wire = installTrpcWire({
    'reaction.toggleWithPoints': () => {
      if (refuse) throw new Error(REFUSAL);
      return { result: 'created', eventPoints: [] };
    },
  });
  renderWithTrpcWire(
    <>
      <Notifications />
      <Reactions
        entityType="image"
        entityId={entityId}
        reactions={[]}
        metrics={{ likeCount: 12, heartCount: 0, laughCount: 0, cryCount: 0 }}
      />
    </>,
    { viewer: { id: 1, username: 'me' }, flags: {} }
  );
}

describe('a reaction', () => {
  test('the server refuses: the count goes back and the viewer is told why', async () => {
    renderReactions(9201, true);
    const like = page.getByRole('button', { name: 'Like reaction' });
    await expect.element(like).toHaveTextContent('12');

    await like.click();

    await expect.element(page.getByText(REFUSAL)).toBeVisible();
    await expect.element(page.getByText("Your reaction wasn't saved")).toBeVisible();
    await expect.element(like).toHaveTextContent('12');
  });

  test('control: an accepted reaction keeps its count and shows no notice', async () => {
    renderReactions(9202, false);
    const like = page.getByRole('button', { name: 'Like reaction' });
    await expect.element(like).toHaveTextContent('12');

    await like.click();

    await expect.element(like).toHaveTextContent('13');
    expect(document.body.textContent).not.toContain("Your reaction wasn't saved");
  });
});
