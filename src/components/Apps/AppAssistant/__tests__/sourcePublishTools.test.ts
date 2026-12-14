import { describe, expect, it } from 'vitest';
import {
  NO_APP_FOR_SOURCE,
  PUBLISH_APP_SOURCE,
  createSourcePublishTools,
  sourcePublishOfferOf,
} from '@civitai/app-assistant';
import { createAssistantGate } from '~/components/Apps/AppAssistant/assistantGate';

/**
 * `publish_app_source` only OFFERS: it calls nothing, and returns the offer the page's card shows
 * (`assistantSourcePublish.ts`), whose press is the only thing that changes the source's visibility.
 */

const tools = (app: string | null) =>
  createSourcePublishTools({
    current: () => app,
    nextId: () => 'offer-7',
    listingStatus: async () => 'approved',
  });

describe('publish_app_source', () => {
  it('returns an offer naming the open app and the change, for the card', async () => {
    const output = await tools('pixel-garden')[PUBLISH_APP_SOURCE]!.execute({ public: true });
    expect(output).toMatchObject({
      awaitsUser: true,
      sourcePublish: 'offer-7',
      app: 'pixel-garden',
      public: true,
    });
    expect(
      sourcePublishOfferOf({ name: PUBLISH_APP_SOURCE, input: {}, output, isError: false })
    ).toEqual(output);
  });

  it('offers nothing without an open app, or without a yes-or-no', async () => {
    await expect(
      (async () => tools(null)[PUBLISH_APP_SOURCE]!.execute({ public: true }))()
    ).rejects.toThrow(NO_APP_FOR_SOURCE);
    await expect(
      (async () => tools('pixel-garden')[PUBLISH_APP_SOURCE]!.execute({ public: 'yes' }))()
    ).rejects.toThrow('public must be true or false.');
  });

  it('a refused, failed or subagent call is no offer: the card shows no button for it', async () => {
    const output = await tools('pixel-garden')[PUBLISH_APP_SOURCE]!.execute({ public: true });
    const base = { name: PUBLISH_APP_SOURCE, input: {}, output, isError: false };
    expect(sourcePublishOfferOf({ ...base, refused: 'no' })).toBeNull();
    expect(sourcePublishOfferOf({ ...base, isError: true })).toBeNull();
    expect(sourcePublishOfferOf({ ...base, subagent: 'call-1' })).toBeNull();
    expect(sourcePublishOfferOf({ ...base, name: 'set_feedback_status' })).toBeNull();
  });

  it('the page offers the tool only when it can carry out the press', () => {
    expect(Object.keys(createAssistantGate().tools)).not.toContain(PUBLISH_APP_SOURCE);
    const gate = createAssistantGate({
      openApp: () => 'pixel-garden',
      sourcePublish: { setPublic: async () => ({ public: true, url: null }) },
    });
    expect(Object.keys(gate.tools)).toContain(PUBLISH_APP_SOURCE);
  });
});
