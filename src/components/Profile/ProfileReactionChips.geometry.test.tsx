import { Button } from '@mantine/core';
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { renderAtViewport } from '../../../test/geometry-setup';
import { ProfileSection } from '~/components/Profile/ProfileSection';
import sectionClasses from '~/components/Profile/ProfileSection.module.css';

afterEach(() => cleanup());

const colorOf = (el: Element) => getComputedStyle(el).color;
const root = (id: string) => document.querySelector(`[data-testid="${id}"]`)!;
const button = (id: string, name: string) =>
  [...root(id).querySelectorAll('button')].find((b) => b.textContent === name)!;

// An unreacted reaction chip is a gray subtle Mantine Button (Reactions.tsx `ReactionBadge`); a reacted
// one is `light`. The chip stands in here as that variant so the test needs no tRPC or session.
describe('subtle buttons on a redesigned profile panel', () => {
  test('only the section action and marked link buttons turn link-coloured', async () => {
    await renderAtViewport(
      <>
        <div data-testid="panel" className={sectionClasses.panelLayout}>
          <div className={sectionClasses.profileSection}>
            <ProfileSection
              title="Images"
              icon={null}
              action={<Button variant="subtle">View all</Button>}
            >
              <Button variant="subtle" color="gray">
                Unreacted chip
              </Button>
              <Button variant="light">Reacted chip</Button>
              <Button variant="subtle" className={sectionClasses.linkButton}>
                Show more
              </Button>
            </ProfileSection>
          </div>
        </div>
        <div data-testid="plain">
          <Button variant="subtle" color="gray">
            Unreacted chip
          </Button>
        </div>
      </>
    );

    // What link-coloured means: the panel's anchor colour, resolved by the browser.
    const probe = document.createElement('span');
    probe.style.color = getComputedStyle(root('panel')).getPropertyValue('--mantine-color-anchor');
    document.body.append(probe);
    const anchor = colorOf(probe);
    probe.remove();

    // Positive control: the intent of the panel rule survives the narrowing.
    expect(colorOf(button('panel', 'View all'))).toBe(anchor);
    expect(colorOf(button('panel', 'Show more'))).toBe(anchor);
    // The regression: an unreacted chip is coloured as it is outside a panel, not as a link.
    expect(colorOf(button('panel', 'Unreacted chip'))).toBe(
      colorOf(button('plain', 'Unreacted chip'))
    );
    expect(colorOf(button('panel', 'Unreacted chip'))).not.toBe(anchor);
  });
});
