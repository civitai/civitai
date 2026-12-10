// The reconnect refresh rule as a function of its inputs (no own-module mocks; .claude/rules/testing.md).
import { describe, expect, it, vi } from 'vitest';
import {
  createRunWhenVisible,
  refreshAfterReconnect,
} from '~/components/Signals/reconnect-refresh';

/** A document whose visibility the test flips, dispatching `visibilitychange` like a browser. */
function fakeDocument(initial: DocumentVisibilityState) {
  const target = new EventTarget();
  const doc = {
    visibilityState: initial,
    addEventListener: vi.fn(target.addEventListener.bind(target)),
    removeEventListener: vi.fn(target.removeEventListener.bind(target)),
    set(next: DocumentVisibilityState) {
      doc.visibilityState = next;
      target.dispatchEvent(new Event('visibilitychange'));
    },
  };
  return doc;
}

function fakeUtils() {
  return {
    buzz: { getBuzzAccount: { invalidate: vi.fn() } },
    system: { getSiteStatus: { invalidate: vi.fn() } },
    orchestrator: { queryGeneratedImages: { invalidate: vi.fn() } },
  };
}

function setup(initial: DocumentVisibilityState) {
  const doc = fakeDocument(initial);
  const gate = createRunWhenVisible(doc as unknown as Document);
  const utils = fakeUtils();
  const reconnect = (longDisconnect = false) =>
    refreshAfterReconnect(utils, { longDisconnect, runWhenVisible: gate.run });
  return { doc, gate, utils, reconnect };
}

describe('refreshAfterReconnect', () => {
  it('refreshes the balance and site status at once in a visible tab', () => {
    const { utils, reconnect } = setup('visible');
    reconnect();
    expect(utils.buzz.getBuzzAccount.invalidate).toHaveBeenCalledTimes(1);
    expect(utils.system.getSiteStatus.invalidate).toHaveBeenCalledTimes(1);
    expect(utils.orchestrator.queryGeneratedImages.invalidate).not.toHaveBeenCalled();
  });

  it('holds the refresh in a hidden tab until it is visible again', () => {
    const { doc, utils, reconnect } = setup('hidden');
    reconnect();
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();
    expect(utils.system.getSiteStatus.invalidate).not.toHaveBeenCalled();

    doc.set('visible');
    expect(utils.buzz.getBuzzAccount.invalidate).toHaveBeenCalledTimes(1);
    expect(utils.system.getSiteStatus.invalidate).toHaveBeenCalledTimes(1);
  });

  it('refreshes once on return however many reconnects the hidden tab saw', () => {
    const { doc, utils, reconnect } = setup('hidden');
    for (let i = 0; i < 5; i++) reconnect();
    // One listener for the whole run of held refreshes, not one per reconnect.
    expect(doc.addEventListener).toHaveBeenCalledTimes(1);

    doc.set('visible');
    doc.set('hidden');
    doc.set('visible');
    expect(utils.buzz.getBuzzAccount.invalidate).toHaveBeenCalledTimes(1);
    expect(doc.removeEventListener).toHaveBeenCalledTimes(1);
  });

  it('does not run on a change that leaves the tab hidden', () => {
    const { doc, utils, reconnect } = setup('hidden');
    reconnect();
    doc.set('hidden');
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();
  });

  it('refreshes again for a reconnect after the tab came back', () => {
    const { doc, utils, reconnect } = setup('hidden');
    reconnect();
    doc.set('visible');
    reconnect();
    expect(utils.buzz.getBuzzAccount.invalidate).toHaveBeenCalledTimes(2);
  });

  it('refreshes the generation queue after a long disconnect without waiting, hidden or not', () => {
    for (const visibility of ['hidden', 'visible'] as const) {
      const { utils, reconnect } = setup(visibility);
      reconnect(true);
      expect(utils.orchestrator.queryGeneratedImages.invalidate).toHaveBeenCalledTimes(1);
    }
  });

  it('drops a held refresh on dispose', () => {
    const { doc, gate, utils, reconnect } = setup('hidden');
    reconnect();
    gate.dispose();
    doc.set('visible');
    expect(utils.buzz.getBuzzAccount.invalidate).not.toHaveBeenCalled();
  });
});
