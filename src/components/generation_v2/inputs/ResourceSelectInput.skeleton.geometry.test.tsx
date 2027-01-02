import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import {
  LOADABLE_IMAGE_DATA_URI,
  nextLayout,
  NARROW_PHONE_VIEWPORT,
  PHONE_VIEWPORT,
  renderAtViewport,
  type Viewport,
} from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ResourceDataProvider } from '~/components/generation_v2/inputs/ResourceDataProvider';
import { ResourceSelectInput } from '~/components/generation_v2/inputs/ResourceSelectInput';
import { AppProvider } from '~/providers/AppProvider';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import type { UserContentSettings } from '~/server/schema/user.schema';
import { type ResourceData, useResourceDataStore } from '~/store/resource-data.store';

// The generation form's model card on a phone, against the real stylesheet. While the selected
// model's data loads it shows a skeleton; when the data lands the real card replaces it. Users'
// layout shifts on /generate landed on the form's inputs: the skeleton was shorter than the card,
// so everything under it dropped when the card arrived.
//
// Everything here is real (provider, store, card); the data lands by writing the resource-data
// store, which is what the provider's fetch does when it returns.

function resource(id: number): ResourceData {
  return {
    id,
    name: 'v1.0',
    baseModel: 'SDXL 1.0',
    trainedWords: [],
    canGenerate: true,
    hasAccess: true,
    strength: 1,
    settings: { strength: { min: -1, max: 2, default: 1 } },
    air: `urn:air:sdxl:checkpoint:civitai:1@${id}`,
    model: { id: 1, name: 'A Checkpoint With A Fairly Long Name', type: 'Checkpoint' },
    image: {
      id: 1,
      url: LOADABLE_IMAGE_DATA_URI,
      width: 1,
      height: 1,
      hash: '',
      type: 'image',
      nsfwLevel: 1,
    },
  } as unknown as ResourceData;
}

type Variant = { flush: boolean; withChildren?: boolean };

function Form({ id, flush, withChildren }: Variant & { id: number }) {
  return (
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FixedSessionProvider user={{ id: 1, username: 'me' }}>
        <FixedFeatureFlagsProvider flags={{}}>
          <AppProvider
            settings={{} as UserContentSettings}
            seed={1}
            canIndex={false}
            liveNow={false}
            domain="blue"
            host={window.location.host}
            serverDomains={{
              green: { primary: 'civitai.green', aliases: [] },
              blue: { primary: window.location.host, aliases: [] },
              red: { primary: 'civitai.red', aliases: [] },
            }}
            availableOAuthProviders={[]}
            verifiedBot={null}
            isAuthed
          >
            <ResourceDataProvider>
              <div className="flex flex-col gap-2 p-3">
                <ResourceSelectInput
                  value={{ id }}
                  onChange={() => undefined}
                  flush={flush}
                  allowRemove={!flush}
                >
                  {/* A row under the card's, as the upscaler's version picker. */}
                  {withChildren && <div style={{ height: 36 }}>versions</div>}
                </ResourceSelectInput>
                <div data-testid="next-input">the next input</div>
              </div>
            </ResourceDataProvider>
          </AppProvider>
        </FixedFeatureFlagsProvider>
      </FixedSessionProvider>
    </ScriptedTrpcNetwork>
  );
}

afterEach(() => {
  useResourceDataStore.setState({ resources: new Map(), notFound: new Set() });
});

const nextTop = () => page.getByTestId('next-input').element().getBoundingClientRect().top;

let nextId = 9100;
async function skeletonThenCard(variant: Variant, viewport: Viewport) {
  const id = nextId++;
  await renderAtViewport(<Form id={id} {...variant} />, viewport);
  // The wrapper's only child is the skeleton, then the card that replaces it, in the same slot.
  const slot = () =>
    document.querySelector('.mantine-InputWrapper-root')!.lastElementChild!.getBoundingClientRect();
  const skeletons = () =>
    document.querySelectorAll('.mantine-InputWrapper-root .mantine-Skeleton-root');
  await expect.poll(() => skeletons().length).toBeGreaterThan(0);
  await nextLayout();
  const skeleton = slot();
  const before = nextTop();

  useResourceDataStore.getState()._setFetched([resource(id)]);
  await expect.element(page.getByText('A Checkpoint With A Fairly Long Name')).toBeVisible();
  expect(skeletons()).toHaveLength(0);
  await nextLayout();
  const card = slot();
  // Positive control: the card drew its preview, the tallest thing in its row.
  expect(document.querySelector('.mantine-InputWrapper-root .size-14')).not.toBeNull();
  return { skeletonHeight: skeleton.height, cardHeight: card.height, moved: nextTop() - before };
}

// Card heights measured in the real cascade: a 56px preview, `p-2`, and a 1px border unless flush.
const cases: { name: string; variant: Variant; cardHeight: number }[] = [
  { name: 'flush (the model card)', variant: { flush: true }, cardHeight: 72 },
  { name: 'bordered', variant: { flush: false }, cardHeight: 74 },
  // 36px row + its 8px margin.
  {
    name: 'bordered, with a row under it',
    variant: { flush: false, withChildren: true },
    cardHeight: 118,
  },
];

describe('the selected resource card on a phone, skeleton to loaded', () => {
  for (const viewport of [PHONE_VIEWPORT, NARROW_PHONE_VIEWPORT])
    for (const { name, variant, cardHeight } of cases)
      test(`${name} at ${viewport.width}px: the skeleton is the card's size, nothing below moves`, async () => {
        const measured = await skeletonThenCard(variant, viewport);
        expect(measured).toEqual({ skeletonHeight: cardHeight, cardHeight, moved: 0 });
      });
});
