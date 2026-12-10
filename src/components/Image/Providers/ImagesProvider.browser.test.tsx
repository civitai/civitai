import { afterEach, describe, expect, test, vi } from 'vitest';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { constants } from '~/server/common/constants';
import type { ImageGetInfinite } from '~/types/router';
import { TREE_FARM_EVENT } from '~/components/Events/TreeFarm/tree-farm.types';

const VIEWER = { id: 7, username: 'me_farmer' };
const images = [
  { id: 101, postId: 1, user: { id: constants.system.officialUserId } },
  { id: 102, postId: 2, user: { id: 55 } },
] as unknown as ImageGetInfinite;

let wire: ReturnType<typeof installTrpcWire> | undefined;
let mounted: { unmount: () => void } | undefined;
afterEach(() => {
  mounted?.unmount();
  wire?.restore();
  mounted = wire = undefined;
});

async function renderFeed(treeFarm2026: boolean) {
  wire = installTrpcWire({
    'event.getAccess': () => 'open',
    'treeFarm.getTreeCards': () => ({}),
  });
  mounted = await renderWithTrpcWire(
    <ImagesProvider images={images}>
      <div>feed</div>
    </ImagesProvider>,
    { viewer: VIEWER, flags: { treeFarm2026 } }
  );
  return wire;
}

describe('a feed holding an official-account image', () => {
  test('with treeFarm2026 off, asks for no tree cards and no Tree Farm access', async () => {
    const { callsTo } = await renderFeed(false);
    // An absence needs a wait: long enough for the access query and the batch behind it to go out.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const treeFarmAccess = callsTo('event.getAccess').filter(
      (call) => (call.input as { event: string }).event === TREE_FARM_EVENT
    );
    expect(treeFarmAccess).toHaveLength(0);
    expect(callsTo('treeFarm.getTreeCards')).toHaveLength(0);
  });

  test('with treeFarm2026 on, asks for the official image only', async () => {
    const { callsTo } = await renderFeed(true);
    await vi.waitFor(() =>
      expect(callsTo('treeFarm.getTreeCards').map((call) => call.input)).toEqual([
        expect.objectContaining({ imageIds: [101] }),
      ])
    );
  });
});
