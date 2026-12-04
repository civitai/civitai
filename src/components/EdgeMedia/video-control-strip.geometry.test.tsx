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

// The hat sits where it sits; the video is then slid so its bottom edge lands `intoStrip` px
// below the hat's hit area centre (a negative number puts the hat above the strip).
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
      {/* What a dragged or being-placed sticker is: interactive, and not a placed decoration. */}
      <button
        data-testid="draft"
        style={{
          position: 'absolute',
          left: 300,
          top: 0,
          width: 40,
          height: 40,
          pointerEvents: 'auto',
        }}
      />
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
const settle = () => new Promise((r) => setTimeout(r, 120));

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

  test('a hat above the strip stays clickable', async () => {
    await show({ guarded: true, videoBottomBelowHat: VIDEO_CONTROL_STRIP_PX + 80 });
    expect(underHat()).toBe(document.querySelector(`[${DECORATION_HIT_ATTR}]`));
  });

  test('a draft or dragged sticker, which carries no hit attribute, stays interactive in the strip', async () => {
    await show({ guarded: true, videoBottomBelowHat: 10 });
    const draft = document.querySelector<HTMLElement>('[data-testid="draft"]')!;
    const video = document.querySelector('[data-testid="video"]')!.getBoundingClientRect();
    draft.style.top = `${video.bottom - 20 - draft.offsetParent!.getBoundingClientRect().top}px`;
    const rect = draft.getBoundingClientRect();
    expect(document.elementFromPoint(rect.left + 10, rect.top + 10)).toBe(draft);
  });
});
