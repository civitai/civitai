import { Button } from '@mantine/core';
import clsx from 'clsx';
import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { Tooltip } from '~/components/MantineOverlays';
import { AppError } from '~/components/Apps/AppAssistant/YourApps';

/**
 * Just above the chat's message box while the open app is paused: nothing starts it by itself (starting it pauses the
 * one that runs), so the user can, here. Follows the app while it starts, whoever started it.
 *
 * Mobile first: one slim row (a status dot, the app's state, one compact button kept a 44px target), no card around it.
 * That starting it pauses the app that runs is said on the Start button, not on a second line: its tooltip (hover,
 * focus) and description, and on a touch screen, where a tooltip would only show as the tap already starts it, a
 * confirm in the same row: the first tap says "Starting it pauses <app>." and the button becomes "Start anyway".
 * While it starts, "Starting…" shows in the same row.
 */
/** How long a touch confirm waits for its second tap before the button goes back to Start app. */
const CONFIRM_MS = 5000;

export function PausedAppNotice({
  app,
  starting,
  canStart,
  pending,
  pauses,
  error,
  slow = false,
  onCheckAgain,
  onStart,
}: {
  app: string;
  /** The app is starting: by this notice, a held message, or anywhere else. */
  starting: boolean;
  /** Paused, and not being started by something other than this notice. */
  canStart: boolean;
  /** This notice's own start is on its way. */
  pending: boolean;
  /** The app that runs now, which starting this one pauses. */
  pauses: string | null;
  error: unknown;
  /** Still starting after the page stopped asking (APP_START_TIMEOUT_MS). */
  slow?: boolean;
  onCheckAgain?: () => void;
  onStart: () => void;
}) {
  const pausesId = useId();
  const pausesText = !starting && pauses ? `Starting it pauses ${pauses}.` : null;
  // A touch tap on Start while another app runs asks first (`armed`), then starts on the next tap.
  const [armed, setArmed] = useState(false);
  const pointer = useRef<string | null>(null);
  const confirming = armed && !!pausesText && canStart;
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  // Another app to pause, or none: a confirm asked for the old one is not carried over.
  useEffect(() => setArmed(false), [pauses, canStart]);
  const start = () => {
    const touch = pointer.current === 'touch' || pointer.current === 'pen';
    pointer.current = null;
    if (pausesText && touch && !armed) return setArmed(true);
    setArmed(false);
    onStart();
  };
  // An app's name gives way (truncated) before the words around it, which stay whole.
  const [before, name, after] = slow
    ? ['', app, ' is slow to start.']
    : starting
    ? ['Starting…', null, '']
    : confirming
    ? ['Starting it pauses ', pauses, '.']
    : ['', app, ' is paused.'];
  const status = `${before}${name ?? ''}${after}`;
  return (
    <section aria-label="App status" className="mb-1.5 px-1">
      <div className="flex min-h-11 items-center gap-2">
        <span
          aria-hidden
          className={clsx(
            'size-2 shrink-0 rounded-full',
            slow ? 'bg-orange-6' : starting ? 'animate-pulse bg-yellow-6' : 'bg-gray-6'
          )}
        />
        {/* A live region: a screen reader hears paused → Starting… → slow as it changes. */}
        <p
          role="status"
          title={status}
          className="m-0 flex min-w-0 flex-1 text-sm font-semibold leading-5"
        >
          {before && <span className="shrink-0 whitespace-pre">{before}</span>}
          {name !== null && <span className="truncate">{name}</span>}
          {after && <span className="shrink-0 whitespace-pre">{after}</span>}
        </p>
        {slow && onCheckAgain && (
          <Button
            size="compact-sm"
            variant="light"
            className="min-h-11 shrink-0"
            onClick={onCheckAgain}
          >
            Check again
          </Button>
        )}
        {canStart && (
          <Tooltip
            label={pausesText}
            disabled={!pausesText}
            withArrow
            position="top-end"
            events={{ hover: true, focus: true, touch: false }}
          >
            <Button
              size="compact-sm"
              className="min-h-11 shrink-0"
              loading={pending}
              onPointerDown={(event: PointerEvent<HTMLButtonElement>) =>
                (pointer.current = event.pointerType)
              }
              onClick={start}
              aria-describedby={pausesText ? pausesId : undefined}
            >
              {confirming ? 'Start anyway' : 'Start app'}
            </Button>
          </Tooltip>
        )}
        {pausesText && (
          <span id={pausesId} className="sr-only">
            {pausesText}
          </span>
        )}
      </div>
      {!starting && <AppError error={error} />}
    </section>
  );
}
