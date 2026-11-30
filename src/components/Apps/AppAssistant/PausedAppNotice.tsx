import { Button } from '@mantine/core';
import clsx from 'clsx';
import { useId } from 'react';
import { Tooltip } from '~/components/MantineOverlays';
import { AppError } from '~/components/Apps/AppAssistant/YourApps';

/**
 * Just above the chat's message box while the open app is paused: nothing starts it by itself (starting it pauses the
 * one that runs), so the user can, here. Follows the app while it starts, whoever started it.
 *
 * Mobile first: one slim row (a status dot, the app's state, one compact button kept a 44px target), no card around it.
 * That starting it pauses the app that runs is said on the Start button (its tooltip and description), not on a second
 * line; while it starts, "Starting…" takes the button's place in the same row.
 */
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
  // The app's name gives way (truncated) before the words after it, which stay whole.
  const [name, rest] = slow
    ? [app, ' is slow to start.']
    : starting
    ? [null, 'Starting…']
    : [app, ' is paused.'];
  const status = `${name ?? ''}${rest}`;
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
          {name !== null && <span className="truncate">{name}</span>}
          <span className="shrink-0 whitespace-pre">{rest}</span>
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
            events={{ hover: true, focus: true, touch: true }}
          >
            <Button
              size="compact-sm"
              className="min-h-11 shrink-0"
              loading={pending}
              onClick={onStart}
              aria-describedby={pausesText ? pausesId : undefined}
            >
              Start app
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
