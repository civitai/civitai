import { describe, expect, test } from 'vitest';
import { renderWithProviders } from '../../../../test/component-setup';
import * as F from '~/tests/pages/models/model-page-fixture';
import { ModelVersionList } from './ModelVersionList';

type Version = (typeof F.MODEL.modelVersions)[number];

async function mountList(versions: Version[]) {
  const { container } = await renderWithProviders(
    <ModelVersionList
      versions={versions}
      selected={versions[0].id}
      onVersionClick={() => undefined}
    />,
    { flags: { imageGeneration: true } }
  );
  await expect.poll(() => container.textContent).toContain(versions[versions.length - 1].name);
  return (name: string) => {
    const button = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(name)
    );
    expect(button, `version tab "${name}"`).toBeDefined();
    return button!.querySelector('[aria-label="Recently loaded"]');
  };
}

describe('ModelVersionList — loaded dot', () => {
  // A resident file on a version without on-site generation used to show the dot.
  test('only a generatable version shows the "Recently loaded" dot', async () => {
    const [a, b] = F.MODEL.modelVersions;
    const dotOn = await mountList([
      { ...a, name: 'Generatable', generatorLoaded: true, canGenerate: true },
      { ...b, name: 'Not generatable', generatorLoaded: true, canGenerate: false },
    ]);

    expect(dotOn('Generatable')).not.toBeNull();
    expect(dotOn('Not generatable')).toBeNull();
  });
});
