import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { EdgeVideo, PREVIEW_PLAY_DWELL_MS } from '~/components/EdgeMedia/EdgeVideo';
import { DEFAULT_PREVIEW_CEILING, previewBudget } from '~/components/EdgeMedia/previewBudget';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore, useDialogStore } from '~/components/Dialog/dialogStore';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { act, StrictMode, useRef } from 'react';

const SRC = '00000001-0000-4000-8000-000000000000';
const OTHER_SRC = '00000002-0000-4000-8000-000000000000';

const hoverFor = (ms: number) => {
  const video = document.querySelector('video')!;
  video.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  vi.advanceTimersByTime(ms);
};

let play: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  play.mockRestore();
});

describe('EdgeVideo — hover to play', () => {
  test('plays after a second of hover by default', async () => {
    renderWithProviders(<EdgeVideo src={SRC} />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());

    hoverFor(1_100);

    expect(play).toHaveBeenCalled();
  });

  test('never plays on hover with hoverPlay off', async () => {
    renderWithProviders(<EdgeVideo src={SRC} hoverPlay={false} />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());

    hoverFor(1_100);

    expect(play).not.toHaveBeenCalled();
  });
});

describe('EdgeVideo — keepPlaying', () => {
  const startByUser = async (props: { keepPlaying?: boolean }) => {
    renderWithProviders(<EdgeVideo src={SRC} html5Controls {...props} />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    const video = document.querySelector('video')!;
    // A native control press fires 'play' without our hover timer.
    video.dispatchEvent(new Event('play'));
    return video;
  };

  test('a video the viewer started keeps playing when the pointer leaves', async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const video = await startByUser({ keepPlaying: true });
    pause.mockClear();

    video.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));

    expect(pause).not.toHaveBeenCalled();
    pause.mockRestore();
  });

  test('without keepPlaying the pointer leaving still pauses it', async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const video = await startByUser({});
    pause.mockClear();

    video.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));

    expect(pause).toHaveBeenCalled();
    pause.mockRestore();
  });

  describe('scrolling away', () => {
    const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    beforeEach(() => {
      observers.length = 0;
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
            observers.push(cb);
          }
          observe = () => undefined;
          unobserve = () => undefined;
          disconnect = () => undefined;
        }
      );
    });
    afterEach(() => vi.unstubAllGlobals());

    const scrollTo = (isIntersecting: boolean) =>
      observers.forEach((cb) => cb([{ isIntersecting }]));

    test('a playing keepPlaying video pauses when it leaves the screen', async () => {
      const pause = vi
        .spyOn(HTMLMediaElement.prototype, 'pause')
        .mockImplementation(() => undefined);
      const video = await startByUser({ keepPlaying: true });
      Object.defineProperty(video, 'paused', { value: false, configurable: true });
      pause.mockClear();

      scrollTo(true);
      expect(pause).not.toHaveBeenCalled();
      scrollTo(false);
      expect(pause).toHaveBeenCalledTimes(1);
      pause.mockRestore();
    });

    test('scrolled in and out within one observer callback, it pauses', async () => {
      const pause = vi
        .spyOn(HTMLMediaElement.prototype, 'pause')
        .mockImplementation(() => undefined);
      const video = await startByUser({ keepPlaying: true });
      Object.defineProperty(video, 'paused', { value: false, configurable: true });
      pause.mockClear();

      // Entries arrive oldest first; the last says it is off-screen now.
      observers.forEach((cb) => cb([{ isIntersecting: true }, { isIntersecting: false }]));
      expect(pause).toHaveBeenCalledTimes(1);
      pause.mockRestore();
    });
  });

  test('a viewer play after pausing a hover preview is kept', async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    renderWithProviders(<EdgeVideo src={SRC} html5Controls keepPlaying />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    const video = document.querySelector('video')!;

    hoverFor(1_100);
    video.dispatchEvent(new Event('play'));
    video.dispatchEvent(new Event('pause'));
    video.dispatchEvent(new Event('play'));
    pause.mockClear();
    video.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));

    expect(pause).not.toHaveBeenCalled();
    pause.mockRestore();
  });

  test('a hover preview still pauses on leave with keepPlaying', async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    renderWithProviders(<EdgeVideo src={SRC} html5Controls keepPlaying />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    const video = document.querySelector('video')!;

    hoverFor(1_100);
    video.dispatchEvent(new Event('play'));
    pause.mockClear();
    video.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));

    expect(pause).toHaveBeenCalled();
    pause.mockRestore();
  });
});

describe('EdgeVideo — only the frontmost layer plays', () => {
  afterEach(() => useDialogStore.getState().closeAll());

  test('a video that mounts under an open dialog stays paused', async () => {
    // The remix card remounts the page behind the detail dialog; that new player is born at
    // depth 1 and used to read itself as the frontmost layer.
    dialogStore.trigger({ id: 'imageDetail_1', component: () => null, type: 'routed-dialog' });

    renderWithProviders(<EdgeVideo src={SRC} autoPlay />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());

    expect(play).not.toHaveBeenCalled();
  });

  test('a video inside the top dialog plays', async () => {
    function Detail() {
      return <EdgeVideo src={SRC} autoPlay />;
    }
    renderWithProviders(<DialogProvider />);
    dialogStore.trigger({ id: 'imageDetail_1', component: Detail, type: 'routed-dialog' });
    await vi.waitFor(() => expect(play).toHaveBeenCalled());
  });

  test('a video in a dialog pauses once another dialog opens over it', async () => {
    function Detail() {
      return <EdgeVideo src={SRC} autoPlay />;
    }
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    renderWithProviders(<DialogProvider />);
    dialogStore.trigger({ id: 'imageDetail_1', component: Detail, type: 'routed-dialog' });
    await vi.waitFor(() => expect(play).toHaveBeenCalled());

    dialogStore.trigger({ id: 'imageDetail_2', component: () => null, type: 'routed-dialog' });
    await vi.waitFor(() => expect(pause).toHaveBeenCalled());
    pause.mockRestore();
  });

  test('a video in a dialog plays again once the dialog over it closes', async () => {
    function Detail() {
      return <EdgeVideo src={SRC} autoPlay />;
    }
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    renderWithProviders(<DialogProvider />);
    dialogStore.trigger({ id: 'imageDetail_1', component: Detail, type: 'routed-dialog' });
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
    dialogStore.trigger({ id: 'imageDetail_2', component: () => null, type: 'routed-dialog' });
    await vi.waitFor(() => expect(pause).toHaveBeenCalled());

    dialogStore.closeById('imageDetail_2');

    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    pause.mockRestore();
  });

  test('a player on the page plays while no dialog is open, and again after one closes', async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    renderWithProviders(<EdgeVideo src={SRC} autoPlay />);
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));

    dialogStore.trigger({ id: 'imageDetail_1', component: () => null, type: 'routed-dialog' });
    await vi.waitFor(() => expect(pause).toHaveBeenCalled());
    dialogStore.closeById('imageDetail_1');

    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    pause.mockRestore();
  });
});

describe('EdgeVideo — standby', () => {
  test('an on-screen slide that is not the current one never plays', async () => {
    // The carousel keeps its neighbours mounted, and one that is still partly in view mid-slide
    // used to start itself through the in-view check.
    renderWithProviders(<EdgeVideo src={SRC} options={{ anim: true }} standby />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    // long enough for the in-view observer to have reported (frames, not the faked timers)
    for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);

    expect(play).not.toHaveBeenCalled();
  });

  test('the current slide, same placement, does play', async () => {
    renderWithProviders(<EdgeVideo src={SRC} options={{ anim: true }} />);

    await vi.waitFor(() => expect(play).toHaveBeenCalled());
  });
});

function InScrollArea({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <ScrollAreaContext.Provider value={{ ref }}>
      <div ref={ref} style={{ height: 300, overflow: 'auto' }}>
        {children}
      </div>
    </ScrollAreaContext.Provider>
  );
}

describe('EdgeVideo — fullscreen', () => {
  let pause: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    pause = vi.spyOn(HTMLMediaElement.prototype, 'pause');
  });
  afterEach(async () => {
    pause.mockRestore();
    useDialogStore.getState().closeAll();
    if (document.fullscreenElement) await document.exitFullscreen();
  });

  async function maximize() {
    const video = document.querySelector('video')!;
    // requestFullscreen needs a user gesture; a click through the test driver is a trusted one.
    await userEvent.click(video);
    const wrapper = video.parentElement!;
    await wrapper.requestFullscreen();
    await vi.waitFor(() => expect(document.fullscreenElement).toBe(wrapper));
    pause.mockClear();
    return video;
  }

  test('a maximized video that stops being the current slide pauses', async () => {
    const screen = await renderWithProviders(<EdgeVideo src={SRC} autoPlay />);
    const video = await maximize();

    await screen.rerender(<EdgeVideo src={SRC} standby />);

    await vi.waitFor(() => expect(pause.mock.contexts).toContain(video));
  });

  test('a maximized video pauses once a dialog opens over it', async () => {
    function Detail() {
      return <EdgeVideo src={SRC} autoPlay />;
    }
    await renderWithProviders(<DialogProvider />);
    dialogStore.trigger({ id: 'imageDetail_1', component: Detail, type: 'routed-dialog' });
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    const video = await maximize();

    dialogStore.trigger({ id: 'imageDetail_2', component: () => null, type: 'routed-dialog' });

    await vi.waitFor(() => expect(pause.mock.contexts).toContain(video));
  });

  test('a maximized video that stays the current slide keeps playing', async () => {
    // In the top layer it no longer intersects the scroll area the in-view check watches.
    await renderWithProviders(
      <InScrollArea>
        <EdgeVideo src={SRC} options={{ anim: true }} />
      </InScrollArea>
    );
    await vi.waitFor(() => expect(play).toHaveBeenCalled());
    const video = await maximize();
    for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);

    expect(pause.mock.contexts).not.toContain(video);
  });

  test('the fullscreen button opens the native player where only the video can go fullscreen', async () => {
    // iPhone Safari: no Element.requestFullscreen, only HTMLVideoElement.webkitEnterFullscreen.
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'requestFullscreen')!;
    delete (Element.prototype as Partial<Element>).requestFullscreen;
    try {
      await renderWithProviders(<EdgeVideo src={SRC} controls />);
      await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
      const video = document.querySelector('video')!;
      const webkitEnterFullscreen = vi.fn();
      Object.assign(video, { webkitEnterFullscreen });
      video.dispatchEvent(new Event('canplay'));
      await vi.waitFor(() =>
        expect(document.querySelector('svg.tabler-icon-maximize')).toBeTruthy()
      );

      await userEvent.click(document.querySelector('svg.tabler-icon-maximize')!.closest('button')!);

      expect(webkitEnterFullscreen).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(Element.prototype, 'requestFullscreen', descriptor);
    }
  });
});

describe('EdgeVideo — autoplay', () => {
  test('survives a browser whose play() returns undefined (old iOS Safari)', async () => {
    play.mockReturnValue(undefined);

    renderWithProviders(<EdgeVideo src={SRC} autoPlay />);

    await vi.waitFor(() => expect(play).toHaveBeenCalled());
    expect(document.querySelector('video')).toBeTruthy();
  });
});

describe('EdgeVideo — scrolled past in a feed', () => {
  const observers: Array<(entries: Array<{ intersectionRatio: number }>) => void> = [];
  beforeEach(() => {
    observers.length = 0;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: Array<{ intersectionRatio: number }>) => void) {
          observers.push(cb);
        }
        observe = () => undefined;
        unobserve = () => undefined;
        disconnect = () => undefined;
      }
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  // Lets React commit pending updates (frames, not the faked timers).
  const nextFrames = async () => {
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
  };
  const scrollTo = async (intersectionRatio: number) => {
    observers.forEach((cb) => cb([{ intersectionRatio }]));
    await nextFrames();
  };

  async function mount(props: Partial<React.ComponentProps<typeof EdgeVideo>> = {}) {
    await renderWithProviders(<EdgeVideo src={SRC} options={{ anim: true }} {...props} />);
    await vi.waitFor(() => expect(observers.length).toBeGreaterThan(0));
  }

  test('a preview the viewer scrolls straight past never starts', async () => {
    await mount();

    await scrollTo(1);
    vi.advanceTimersByTime(PREVIEW_PLAY_DWELL_MS - 50);
    await scrollTo(0);
    vi.advanceTimersByTime(PREVIEW_PLAY_DWELL_MS);
    await nextFrames();

    expect(play).not.toHaveBeenCalled();
  });

  test('a preview the viewer stops on plays', async () => {
    await mount();

    await scrollTo(1);
    vi.advanceTimersByTime(PREVIEW_PLAY_DWELL_MS);

    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
  });

  const mountMany = async (total: number) => {
    await renderWithProviders(
      <>
        {Array.from({ length: total }, (_, i) => (
          <EdgeVideo key={i} src={SRC} options={{ anim: true }} />
        ))}
      </>
    );
    await vi.waitFor(() => expect(observers.length).toBe(total));
  };
  const allInView = async () => {
    await scrollTo(1);
    vi.advanceTimersByTime(PREVIEW_PLAY_DWELL_MS);
    await nextFrames();
  };

  let pause: ReturnType<typeof vi.spyOn>;
  // A video is playing when its last call was play(); mount pauses every element once.
  const playingNow = () => {
    const last = new Map<unknown, { call: 'play' | 'pause'; order: number }>();
    for (const [call, spy] of [
      ['play', play],
      ['pause', pause],
    ] as const) {
      spy.mock.contexts.forEach((video: unknown, i: number) => {
        const order = spy.mock.invocationCallOrder[i];
        if ((last.get(video)?.order ?? -1) < order) last.set(video, { call, order });
      });
    }
    return [...last.values()].filter((l) => l.call === 'play').length;
  };
  beforeEach(() => {
    previewBudget.resetForTest();
    pause = vi.spyOn(HTMLMediaElement.prototype, 'pause');
  });
  afterEach(() => {
    pause.mockRestore();
    previewBudget.resetForTest();
  });

  test('a healthy device plays every in-view preview up to the default ceiling', async () => {
    await mountMany(DEFAULT_PREVIEW_CEILING);
    await allInView();

    expect(playingNow()).toBe(DEFAULT_PREVIEW_CEILING);
  });

  test('a feed zoomed out until every preview is in view plays at most the ceiling', async () => {
    await mountMany(DEFAULT_PREVIEW_CEILING * 2);
    await allInView();

    expect(playingNow()).toBe(DEFAULT_PREVIEW_CEILING);
  });

  test('a playing preview whose visibility changes keeps its slot', async () => {
    previewBudget.resetForTest(4);
    await mountMany(5);
    await allInView();

    // Ratio crossings while still in view must not free the slot for the waiting fifth.
    await scrollTo(0.6);
    vi.advanceTimersByTime(PREVIEW_PLAY_DWELL_MS);
    await nextFrames();

    expect(playingNow()).toBe(4);
  });

  const feed = (ids: number[], srcOf: (id: number) => string = () => SRC, autoPlayId?: number) => (
    <>
      {ids.map((id) => (
        <EdgeVideo key={id} src={srcOf(id)} options={{ anim: true }} autoPlay={id === autoPlayId} />
      ))}
    </>
  );

  test('a granted preview that unmounts frees its slot for a waiting one', async () => {
    previewBudget.resetForTest(4);
    const view = await renderWithProviders(feed([0, 1, 2, 3, 4]));
    await vi.waitFor(() => expect(observers.length).toBe(5));
    await allInView();
    expect(play).toHaveBeenCalledTimes(4);

    await view.rerender(feed([1, 2, 3, 4]));
    await nextFrames();

    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(5));
  });

  test('a granted preview whose source changes frees its slot for a waiting one', async () => {
    previewBudget.resetForTest(4);
    const view = await renderWithProviders(feed([0, 1, 2, 3, 4]));
    await vi.waitFor(() => expect(observers.length).toBe(5));
    await allInView();
    expect(play).toHaveBeenCalledTimes(4);

    await view.rerender(feed([0, 1, 2, 3, 4], (id) => (id === 0 ? OTHER_SRC : SRC)));
    await nextFrames();

    const waitingOne = [...document.querySelectorAll('video')].at(-1);
    await vi.waitFor(() => expect(play.mock.contexts).toContain(waitingOne));
  });

  test('a granted preview that becomes autoPlay frees its slot for a waiting one', async () => {
    previewBudget.resetForTest(4);
    const view = await renderWithProviders(feed([0, 1, 2, 3, 4]));
    await vi.waitFor(() => expect(observers.length).toBe(5));
    await allInView();
    expect(play).toHaveBeenCalledTimes(4);

    await view.rerender(feed([0, 1, 2, 3, 4], () => SRC, 0));
    await nextFrames();

    const waitingOne = [...document.querySelectorAll('video')].at(-1);
    await vi.waitFor(() => expect(play.mock.contexts).toContain(waitingOne));
  });

  test('a preview that has loaded keeps its slot', async () => {
    previewBudget.resetForTest(4);
    await mountMany(5);
    await allInView();

    // Loading flips state after the slot was granted; the waiting fifth must stay waiting.
    document.querySelectorAll('video').forEach((v) => v.dispatchEvent(new Event('canplay')));
    await nextFrames();
    vi.advanceTimersByTime(PREVIEW_PLAY_DWELL_MS);
    await nextFrames();

    expect(playingNow()).toBe(4);
  });

  test('a waiting preview starts once a playing one leaves view', async () => {
    previewBudget.resetForTest(4);
    await mountMany(5);
    await allInView();
    expect(playingNow()).toBe(4);

    observers[0]([{ intersectionRatio: 0 }]);
    await nextFrames();

    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(5));
    expect(playingNow()).toBe(4);
  });

  test('a preview scrolled in and out within one observer callback gives its slot back', async () => {
    previewBudget.resetForTest(4);
    await mountMany(5);
    await allInView();
    expect(playingNow()).toBe(4);

    // A busy main thread batches entries, oldest first: the first preview is now out of view.
    observers[0]([{ intersectionRatio: 1 }, { intersectionRatio: 0 }]);
    await nextFrames();

    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(5));
    expect(playingNow()).toBe(4);
  });

  test('a preview scrolled out and back in within one observer callback starts', async () => {
    await mount();

    observers[0]([{ intersectionRatio: 0 }, { intersectionRatio: 1 }]);
    vi.advanceTimersByTime(PREVIEW_PLAY_DWELL_MS);

    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
  });

  test('a decode error on a playing preview lowers the ceiling and pauses the newest', async () => {
    previewBudget.resetForTest(8);
    await mountMany(8);
    await allInView();
    expect(playingNow()).toBe(8);

    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'error', { value: { code: 3 }, configurable: true });
    Object.defineProperty(video, 'currentTime', { value: 2, configurable: true });
    video.dispatchEvent(new Event('error'));
    await nextFrames();

    await vi.waitFor(() => expect(playingNow()).toBe(4));
    expect(previewBudget.ceiling).toBe(4);
  });

  test('a decode error before the first frame is a bad file, not a device problem', async () => {
    previewBudget.resetForTest(8);
    await mountMany(8);
    await allInView();

    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'error', { value: { code: 3 }, configurable: true });
    video.dispatchEvent(new Event('error'));
    await nextFrames();

    expect(previewBudget.ceiling).toBe(8);
    expect(playingNow()).toBe(8);
  });

  test('a missing file is not a device problem', async () => {
    previewBudget.resetForTest(8);
    await mountMany(8);
    await allInView();

    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'error', { value: { code: 4 }, configurable: true });
    Object.defineProperty(video, 'currentTime', { value: 2, configurable: true });
    video.dispatchEvent(new Event('error'));
    await nextFrames();

    expect(previewBudget.ceiling).toBe(8);
    expect(playingNow()).toBe(8);
  });

  describe('dropped frames', () => {
    const frames = { totalVideoFrames: 0, droppedVideoFrames: 0 };
    const setVisibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const dropFrames = (total: number, dropped: number) => {
      frames.totalVideoFrames += total;
      frames.droppedVideoFrames += dropped;
    };
    const mountPlaying = async () => {
      previewBudget.resetForTest(8);
      await mountMany(8);
      await allInView();
      const video = document.querySelector('video')!;
      Object.defineProperty(video, 'paused', { value: false, configurable: true });
      Object.defineProperty(video, 'getVideoPlaybackQuality', {
        value: () => ({ ...frames }),
        configurable: true,
      });
    };
    const SAMPLE_MS = 3_000;
    beforeEach(() => {
      frames.totalVideoFrames = 0;
      frames.droppedVideoFrames = 0;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    });
    afterEach(() => {
      delete (document as { visibilityState?: unknown }).visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });

    test('most frames dropped on a visible page lowers the ceiling', async () => {
      await mountPlaying();

      dropFrames(90, 60);
      vi.advanceTimersByTime(SAMPLE_MS);
      await nextFrames();

      expect(previewBudget.ceiling).toBe(4);
    });

    test('frames dropped while the tab was hidden are not trouble once it is shown again', async () => {
      await mountPlaying();

      setVisibility('hidden');
      dropFrames(90, 88);
      setVisibility('visible');
      vi.advanceTimersByTime(SAMPLE_MS);
      await nextFrames();

      expect(previewBudget.ceiling).toBe(8);
      expect(playingNow()).toBe(8);
    });
  });

  test('a player with controls starts as soon as it is in view', async () => {
    await mount({ controls: true });

    await scrollTo(1);

    expect(play).toHaveBeenCalledTimes(1);
  });
});

describe('EdgeVideo — scrolled out of a feed', () => {
  test('a removed player lets go of its source', async () => {
    const view = await renderWithProviders(<EdgeVideo src={SRC} options={{ anim: true }} />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    const video = document.querySelector('video')!;
    expect(video.querySelectorAll('source').length).toBeGreaterThan(0);

    await view.unmount();

    expect(video.querySelectorAll('source')).toHaveLength(0);
  });

  test('a new source releases the replaced player', async () => {
    const view = await renderWithProviders(<EdgeVideo src={SRC} options={{ anim: true }} />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    const first = document.querySelector('video')!;

    await view.rerender(
      <EdgeVideo src="00000002-0000-4000-8000-000000000000" options={{ anim: true }} />
    );
    await vi.waitFor(() => expect(document.querySelector('video')).not.toBe(first));

    expect(first.querySelectorAll('source')).toHaveLength(0);
    expect(document.querySelector('video')!.querySelectorAll('source').length).toBeGreaterThan(0);
  });

  test('a player that stays mounted keeps its source', async () => {
    // StrictMode runs effect cleanups on a mounted player too.
    await renderWithProviders(
      <StrictMode>
        <EdgeVideo src={SRC} options={{ anim: true }} />
      </StrictMode>
    );
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());

    expect(document.querySelector('video')!.querySelectorAll('source').length).toBeGreaterThan(0);
  });
});

describe('EdgeVideo — one thing sounds at a time', () => {
  // A song player that is playing, as `claimPlayback` sees one.
  const playingSong = async () => {
    const { claimPlayback } = await import('~/components/Audio/exclusive-playback');
    const song = document.createElement('audio');
    document.body.append(song);
    Object.defineProperty(song, 'paused', { configurable: true, value: false });
    const pause = vi.fn();
    claimPlayback(song, pause);
    return pause;
  };

  test('an audible video pauses the song that was playing', async () => {
    // A volume of 0 left by an earlier test would mute it.
    localStorage.clear();
    const pauseSong = await playingSong();
    renderWithProviders(<EdgeVideo src={SRC} muted={false} html5Controls />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());

    document.querySelector('video')!.dispatchEvent(new Event('play'));

    await vi.waitFor(() => expect(pauseSong).toHaveBeenCalledTimes(1));
  });

  test('a muted preview leaves the song playing', async () => {
    const pauseSong = await playingSong();
    renderWithProviders(<EdgeVideo src={SRC} />);
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());

    // `act` flushes the state update and the effect that would claim playback.
    await act(async () => {
      document.querySelector('video')!.dispatchEvent(new Event('play'));
    });

    expect(pauseSong).not.toHaveBeenCalled();
  });
});
