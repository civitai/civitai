// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import type * as MantineCore from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as EventsUtils from '~/components/Events/events.utils';

/**
 * The event film on the hero: a play button on the art that names the film and its length, and a
 * player that opens with sound and offers Join to a viewer who has not joined yet.
 */

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { trigger, onClose } = vi.hoisted(() => ({ trigger: vi.fn(), onClose: vi.fn() }));
vi.mock('~/components/Dialog/dialogStore', () => ({ dialogStore: { trigger } }));
vi.mock('~/components/Dialog/DialogProvider', () => ({
  useDialogContext: () => ({ opened: true, onClose }),
}));
vi.mock('@mantine/core', async (importOriginal) => ({
  ...(await importOriginal<typeof MantineCore>()),
  // Rendered inline so the player lands in the test's host rather than a portal.
  Modal: ({ title, children }: { title: React.ReactNode; children: React.ReactNode }) =>
    React.createElement('div', null, title, children),
}));
vi.mock('~/components/Events/events.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof EventsUtils>()),
  useTeamColor: () => () => 'pink',
}));
// Marks what it would load, so a test can see whether the hero asks for the film.
vi.mock('~/components/EdgeMedia/EdgeMedia', () => ({
  EdgeMedia: ({ src }: { src: string }) => React.createElement('span', { 'data-edge-media': src }),
}));
// The real player needs a scroller and media APIs; this one records what it was told.
vi.mock('~/components/EdgeMedia/EdgeVideo', () => ({
  EdgeVideo: (props: Record<string, unknown>) =>
    React.createElement('video', {
      'data-src': props.src,
      'data-options': JSON.stringify(props.options),
      'data-autoplay': String(props.autoPlay),
      'data-muted': String(props.muted),
      'data-controls': String(props.controls),
      'data-html5-controls': String(props.html5Controls),
      'data-hover-play': String(props.hoverPlay),
    }),
}));
vi.mock('~/components/Countdown/Countdown', () => ({ Countdown: () => null }));
// Marks what it wraps, so a test can see that an action asks a signed-out viewer to sign in.
vi.mock('~/components/LoginRedirect/LoginRedirect', () => ({
  LoginRedirect: ({ children }: { children: React.ReactNode }) =>
    React.createElement('span', { 'data-login-redirect': '' }, children),
}));

const { ScoredEventHero } = await import('~/components/Events/ScoredEvent/ScoredEventHero');
const { HERO_VIDEO_OPTIONS } = await import('~/components/Events/ScoredEvent/scored-event.utils');
const { default: EventVideoModal } = await import(
  '~/components/Events/ScoredEvent/EventVideoModal'
);

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.restoreAllMocks();
  trigger.mockReset();
  onClose.mockReset();
});

function render(element: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(React.createElement(MantineProvider, null, element)));
  return host;
}

const VIDEO = { id: 'ecd5aeef-b4d5-497d-bdd7-51750c302122', title: 'Hats On', duration: 42.411 };
type HeroProps = React.ComponentProps<typeof ScoredEventHero>;
const hero = (over: Partial<HeroProps> = {}, page: Record<string, unknown> = {}) =>
  render(
    React.createElement(ScoredEventHero, {
      data: {
        title: 'Birthday',
        teams: ['Yellow', 'Blue', 'Pink', 'Green'],
        startDate: new Date('2026-11-01T00:00:00.000Z'),
        endDate: new Date('2026-12-01T00:00:00.000Z'),
        page: { headline: 'Hats', heroImage: 'art', heroVideo: VIDEO, ...page },
      } as unknown as HeroProps['data'],
      ended: false,
      onJoin: vi.fn(),
      joining: false,
      ...over,
    })
  );
const watchButton = (page: HTMLElement) =>
  page.querySelector<HTMLButtonElement>('button[aria-label="Watch the Hats On video"]');

describe('hero play button', () => {
  it('sits on the art, named for the film, with its stored length from the first paint', () => {
    const page = hero();
    const button = watchButton(page);
    expect(button?.closest('[data-testid=hero-art]')).not.toBeNull();
    expect(button?.textContent).toBe('Watch · 0:42');
  });

  it.each([
    [84.6, 'Watch · 1:25'],
    [84.5, 'Watch · 1:25'],
    [59.5, 'Watch · 1:00'],
    [undefined, 'Watch'],
    [0, 'Watch'],
    [0.4, 'Watch'],
    [-5, 'Watch'],
    [Infinity, 'Watch'],
  ])('reads a length of %s as %s', (duration, label) => {
    const page = hero({}, { heroVideo: { ...VIDEO, duration } });
    expect(watchButton(page)?.textContent).toBe(label);
  });

  // The length used to be read from the film on every page view; it is stored now, so nothing on
  // the page touches the file until the viewer presses Watch.
  it('loads nothing of the film before Watch is pressed', () => {
    const create = vi.spyOn(document, 'createElement');
    const fetch = vi.spyOn(globalThis, 'fetch');
    const page = hero();
    // The spy sees the hero being built, so an empty list below is a real absence.
    expect(create.mock.calls.some(([tag]) => tag === 'div')).toBe(true);
    expect(
      create.mock.calls.filter(([tag]) => ['video', 'audio', 'source', 'link'].includes(tag))
    ).toEqual([]);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes(VIDEO.id))).toEqual([]);
    // Nothing rendered names the film: no media element, no preload, no source.
    expect(page.innerHTML).not.toContain(VIDEO.id);
    expect(page.querySelector('[data-edge-media=art]')).not.toBeNull();
  });

  it('is absent without a film', () => {
    const page = hero({}, { heroVideo: undefined });
    expect(watchButton(page)).toBeNull();
  });

  it('opens the player with Join for a viewer who has not joined', () => {
    const onJoin = vi.fn();
    const page = hero({ onJoin });
    act(() => watchButton(page)!.click());
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger.mock.calls[0][0]).toEqual({
      component: EventVideoModal,
      props: { video: VIDEO, onJoin },
    });
  });

  it.each([
    ['joined', { team: 'Pink' }],
    ['ended', { ended: true }],
  ])('opens the player without Join once %s', (_, over) => {
    const page = hero(over);
    act(() => watchButton(page)!.click());
    expect(trigger.mock.calls[0][0].props).toEqual({ video: VIDEO, onJoin: undefined });
  });
});

describe('EventVideoModal', () => {
  const modal = (onJoin?: () => unknown) =>
    render(React.createElement(EventVideoModal, { video: VIDEO, onJoin }));
  const joinButton = (page: HTMLElement) =>
    [...page.querySelectorAll('button')].find(
      (b) => b.textContent === 'Join and get your free hat'
    );

  it('plays the uploaded film, with sound and the browser controls', () => {
    const video = modal().querySelector('video');
    expect({ ...video?.dataset }).toEqual({
      src: VIDEO.id,
      options: JSON.stringify(HERO_VIDEO_OPTIONS),
      autoplay: 'true',
      muted: 'false',
      controls: 'true',
      html5Controls: 'true',
      hoverPlay: 'false',
    });
  });

  it('offers Join behind sign-in, and closes once joined', async () => {
    let finish!: () => void;
    const onJoin = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const page = modal(onJoin);
    const button = joinButton(page)!;
    expect(button.closest('[data-login-redirect]')).not.toBeNull();
    act(() => button.click());
    expect(onJoin).toHaveBeenCalledTimes(1);
    // Still joining: the player stays open and the button shows it is working.
    expect(onClose).not.toHaveBeenCalled();
    expect(button.hasAttribute('data-loading')).toBe(true);
    await act(async () => finish());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(button.hasAttribute('data-loading')).toBe(false);
  });

  it('has no Join without a handler', () => {
    expect(joinButton(modal())).toBeUndefined();
  });
});

describe('hero roster choice', () => {
  const box = (page: HTMLElement) =>
    page.querySelector<HTMLInputElement>(
      '[data-testid="roster-opt-in-on-join"] input, input[data-testid="roster-opt-in-on-join"]'
    );

  it('offers the choice under the join button, as given, and reports a tick', () => {
    const onChange = vi.fn();
    const page = hero({ rosterOnJoin: { checked: false, onChange } });
    expect(box(page)!.checked).toBe(false);
    act(() => box(page)!.click());
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('offers no choice when the event has no roster', () => {
    expect(box(hero())).toBeNull();
  });

  it("puts a joined member's switch in their team panel, with no join choice", () => {
    const page = hero({
      team: 'Pink',
      rosterOnJoin: { checked: false, onChange: vi.fn() },
      rosterSwitch: React.createElement('i', { 'data-testid': 'switch' }),
    });
    const panel = page.querySelector('[data-testid="hero-team"]')!;
    expect(panel.querySelector('[data-testid="switch"]')).not.toBeNull();
    expect(box(page)).toBeNull();
  });
});

describe('hero survey call to action', () => {
  const SURVEY = {
    text: 'Tell us how Team Hats went and earn a badge.',
    cta: 'Take the survey',
    href: 'https://survey.civitai.com/s/team-hats-2026',
  };
  const link = (page: HTMLElement) =>
    page.querySelector<HTMLAnchorElement>('[data-testid=hero-survey] a');

  it('links to the survey in a new tab once the event has ended, with no winner named', () => {
    const page = hero({ ended: true }, { survey: SURVEY });
    expect(page.querySelector('[data-testid=hero-survey]')?.textContent).toContain(SURVEY.text);
    expect(link(page)?.textContent).toBe(SURVEY.cta);
    expect(link(page)?.getAttribute('href')).toBe(SURVEY.href);
    expect(link(page)?.getAttribute('target')).toBe('_blank');
    expect(link(page)?.getAttribute('rel')).toContain('noopener');
  });

  it('is absent while the event is running, or when the event sets no survey', () => {
    expect(link(hero({ ended: false }, { survey: SURVEY }))).toBeNull();
    expect(link(hero({ ended: true }))).toBeNull();
  });
});
