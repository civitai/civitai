import { useLayoutEffect, useRef, useState } from 'react';
import { describe, expect, test, vi } from 'vitest';

// A decoration hung over a video's bottom edge must not take the pointer from the controls.
// `elementFromPoint` is what a click or tap gets, so it is the assertion. Needs the real
// stylesheet: the hat's hit area is `pointer-events: auto` from a CSS module.

import { PHONE_VIEWPORT, renderAtViewport } from '../../../test/geometry-setup';
import { EventDecorationOverlay } from '~/components/Cosmetics/EventDecoration/EventDecorationOverlay';
import {
  DECORATION_HIT_ATTR,
  VIDEO_CONTROL_STRIP_PX,
  useVideoControlStrip,
} from '~/components/EdgeMedia/video-control-strip';

const hat = { type: 'hat', event: 'birthday2026', url: 'hat' } as const;
const VIDEO = { width: 360, height: 240 };

function Guard({ rootRef }: { rootRef: React.RefObject<HTMLElement | null> }) {
  useVideoControlStrip(rootRef);
  return null;
}

// The video is slid so its bottom edge lands
// `videoBottomBelowHat` px below the hat's hit area centre. Under VIDEO_CONTROL_STRIP_PX puts the
// hat in the strip; well over it puts the hat above the strip.
function Stage({
  guarded,
  videoBottomBelowHat,
}: {
  guarded: boolean;
  videoBottomBelowHat: number;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current!;
    const hit = root.querySelector('[data-decoration-hit]')?.getBoundingClientRect();
    if (hit)
      setTop(
        hit.top +
          hit.height / 2 +
          videoBottomBelowHat -
          VIDEO.height -
          root.getBoundingClientRect().top
      );
  }, [videoBottomBelowHat]);
  return (
    <div ref={rootRef} className="relative" style={{ width: 390, height: 500 }}>
      {guarded && <Guard rootRef={rootRef} />}
      <video
        data-testid="video"
        controls
        style={{
          position: 'absolute',
          left: 10,
          top: top ?? 0,
          width: VIDEO.width,
          height: VIDEO.height,
        }}
      />
      <div className="absolute" style={{ left: 120, top: 260, width: 120, height: 60 }}>
        <EventDecorationOverlay decoration={hat} />
      </div>
    </div>
  );
}

const hitCentre = () => {
  const rect = document.querySelector(`[${DECORATION_HIT_ATTR}]`)!.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
};
const underHat = () => {
  const { x, y } = hitCentre();
  return document.elementFromPoint(x, y);
};
// The guard acts in an animation frame; this waits out a few.
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
};

async function show(props: { guarded: boolean; videoBottomBelowHat: number }) {
  await renderAtViewport(<Stage {...props} />, PHONE_VIEWPORT);
  await vi.waitFor(() => expect(document.querySelector(`[${DECORATION_HIT_ATTR}]`)).toBeTruthy());
  await settle();
}

describe('decorations over a video control strip', () => {
  test('positive control: with no pass-through the hat takes the pointer from the controls', async () => {
    await show({ guarded: false, videoBottomBelowHat: 10 });
    expect(underHat()).toBe(document.querySelector(`[${DECORATION_HIT_ATTR}]`));
  });

  test('a hat in the bottom strip lets the pointer reach the video, with no pointer move first (touch)', async () => {
    await show({ guarded: true, videoBottomBelowHat: 10 });
    expect(underHat()).toBe(document.querySelector('[data-testid="video"]'));
  });

  test('a hat the video moves away from is clickable again on the next pointer move', async () => {
    await show({ guarded: true, videoBottomBelowHat: 10 });
    const hit = document.querySelector<HTMLElement>(`[${DECORATION_HIT_ATTR}]`)!;
    const video = document.querySelector<HTMLElement>('[data-testid="video"]')!;
    expect(underHat()).toBe(video);
    video.style.top = `${parseFloat(video.style.top) - 200}px`;
    video.parentElement!.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
    await settle();
    expect(underHat()).toBe(hit);
  });

  test('a marked box that grows into the strip after mount (an image loading) lets the pointer through, with no pointer move', async () => {
    await show({ guarded: true, videoBottomBelowHat: VIDEO_CONTROL_STRIP_PX + 80 });
    const root = document.querySelector('[data-testid="video"]')!.parentElement!;
    const video = root.querySelector('video')!.getBoundingClientRect();
    const box = document.createElement('div');
    box.setAttribute(DECORATION_HIT_ATTR, '');
    Object.assign(box.style, {
      position: 'fixed',
      pointerEvents: 'auto',
      left: `${video.left + 10}px`,
      width: '40px',
      top: `${video.bottom - 100}px`,
      height: '0px',
    });
    root.append(box);
    await settle();
    box.style.height = '96px';
    await settle();
    expect(document.elementFromPoint(video.left + 30, video.bottom - 10)).toBe(
      root.querySelector('video')
    );
  });

  test('a hat above the strip stays clickable', async () => {
    await show({ guarded: true, videoBottomBelowHat: VIDEO_CONTROL_STRIP_PX + 80 });
    expect(underHat()).toBe(document.querySelector(`[${DECORATION_HIT_ATTR}]`));
  });

  test("a neighbouring slide's video at the same height does not switch the hat off", async () => {
    await show({ guarded: true, videoBottomBelowHat: VIDEO_CONTROL_STRIP_PX + 80 });
    const hit = document.querySelector<HTMLElement>(`[${DECORATION_HIT_ATTR}]`)!;
    const hatRect = hit.getBoundingClientRect();
    const neighbour = document.createElement('video');
    Object.assign(neighbour.style, {
      position: 'fixed',
      left: `${hatRect.right + 20}px`,
      top: `${hatRect.bottom - 100}px`,
      width: '100px',
      height: '120px',
    });
    document.querySelector('[data-testid="video"]')!.parentElement!.append(neighbour);
    await settle();
    expect(underHat()).toBe(hit);
    neighbour.remove();
  });
});
