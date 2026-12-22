import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BrowserRouterProvider } from '~/components/BrowserRouter/BrowserRouterProvider';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { renderAtViewport } from '../../../../test/geometry-setup';

const decorationOnHover = async (name: string) => {
  const link = page.getByRole('link', { name });
  await link.hover();
  return getComputedStyle(link.element()).textDecorationLine;
};

test('a link underlines on hover by default, and never when it says so', async () => {
  await renderAtViewport(
    <BrowserRouterProvider>
      <RoutedDialogLink name="imageDetail" state={{ imageId: 1 }}>
        Default
      </RoutedDialogLink>
      <RoutedDialogLink name="imageDetail" state={{ imageId: 2 }} underline="never">
        Plain
      </RoutedDialogLink>
    </BrowserRouterProvider>,
    { width: 1440, height: 900 }
  );
  expect(await decorationOnHover('Default')).toBe('underline');
  expect(await decorationOnHover('Plain')).toBe('none');
});
