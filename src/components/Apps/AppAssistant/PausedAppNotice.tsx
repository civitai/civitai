import { Button } from '@mantine/core';
import clsx from 'clsx';
import { useId } from 'react';
import { Tooltip } from '~/components/MantineOverlays';
import { AppError } from '~/components/Apps/AppAssistant/YourApps';

/**
 * Just above the chat's message box while the open app is paused: nothing starts it by itself (starting it pauses the
 * one that runs), so the user can, here. Follows the app while it starts, whoever started it.
 *
 * Start always starts on the first tap. That it pauses the running app is the button's description: small text
 * inside the row on a narrow screen or any touch screen, where a tooltip would only appear as the tap already starts
 * it, and the tooltip (the text visually hidden) on a wide screen with a mouse.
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
  // An app's name gives way (truncated) before the words around it, which stay whole.
  const [before, name, after] = slow
    ? ['', app, ' is slow to start.']
    : starting
    ? ['Starting…', null, '']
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
        <div className="flex min-w-0 flex-1 flex-col">
          {/* A live region: a screen reader hears paused → Starting… → slow as it changes. */}
          <p
            role="status"
            title={status}
            className="m-0 flex min-w-0 text-sm font-semibold leading-5"
          >
            {before && <span className="shrink-0 whitespace-pre">{before}</span>}
            {name !== null && <span className="truncate">{name}</span>}
            {after && <span className="shrink-0 whitespace-pre">{after}</span>}
          </p>
          {/* Under the state, in the same row: hidden only at md and up with a hovering fine pointer. */}
          {pausesText && (
            <span
              id={pausesId}
              className="truncate text-xs leading-4 text-gray-6 dark:text-dark-2 md:[@media(hover:hover)_and_(pointer:fine)]:sr-only"
            >
              {pausesText}
            </span>
          )}
        </div>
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
            // Not on touch: there the hint is shown in the row (at any width), and a tap starts at once.
            events={{ hover: true, focus: true, touch: false }}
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
      </div>
      {!starting && <AppError error={error} />}
    </section>
  );
}
