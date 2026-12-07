import { Text, ThemeIcon } from '@mantine/core';
import { Menu } from '~/components/MantineOverlays';
import { cloneElement, isValidElement, useEffect, useRef, useState } from 'react';
import { IconBrush, IconMovie, IconWand } from '@tabler/icons-react';
import type { RemixKind } from '~/shared/constants/remix.constants';
import { useTrackEvent } from '~/components/TrackView/track.utils';
import {
  canReusePrompt,
  getEngineRefusal,
  getRemixKinds,
  getRemixOptions,
  getSoleRemixOption,
  startPromptReuse,
  startRemix,
  type RemixOptionKey,
  type RemixSourceImage,
} from '~/components/Image/Remix/remix.utils';
import { RemixAppsSection, useRemixApps } from '~/components/Image/Remix/RemixApps';
import { useTourContext } from '~/components/Tours/ToursProvider';
import { remixMenuZIndex } from '~/shared/constants/app-layout.constants';
import { waitForElement } from '~/utils/html-helpers';
import { showErrorNotification } from '~/utils/notifications';

type RemixOption = {
  label: string;
  description: string;
  icon: typeof IconWand;
  /** A colour per option so the three read as distinct things, not a list. */
  color: string;
};

const kindLabels: Record<RemixKind, RemixOption> = {
  edit: {
    label: 'Edit image',
    description: 'Change this image with a prompt',
    icon: IconWand,
    color: 'violet',
  },
  video: {
    label: 'Animate',
    description: 'Turn this image into a video',
    icon: IconMovie,
    color: 'blue',
  },
};

const videoFrameOption: RemixOption = {
  ...kindLabels.video,
  label: 'Animate first frame',
  description: 'Turn the first frame into a new video',
};

const reuseOption: RemixOption = {
  label: 'Reuse prompt & resources',
  description: "Start from this image's settings",
  icon: IconBrush,
  color: 'teal',
};

// The generator panel is already open on the previous form by the time a load fails.
const showRemixError = (error: unknown) =>
  showErrorNotification({
    title: 'Could not load this remix',
    error: error instanceof Error ? error : new Error(String(error)),
  });

function OptionIcon({ option }: { option: RemixOption }) {
  return (
    <ThemeIcon size={36} radius="md" variant="light" color={option.color}>
      <option.icon size={20} stroke={1.7} />
    </ThemeIcon>
  );
}

function OptionLabel({ option }: { option: RemixOption }) {
  return (
    <div className="flex flex-col gap-0.5">
      <Text size="sm" fw={600} lh={1.2}>
        {option.label}
      </Text>
      <Text size="xs" c="dimmed" lh={1.2}>
        {option.description}
      </Text>
    </div>
  );
}

/** Whether the button has anything to offer. Not a hook — callable after an early return. */
export function isRemixMenuVisible(image: RemixSourceImage) {
  return getRemixKinds(image).length > 0 || canReusePrompt(image);
}

export function RemixMenu({
  image,
  source,
  sourceModelVersionId,
  onAction,
  onOpen,
  tourTarget,
  children,
  zIndex,
}: {
  image: RemixSourceImage;
  /** Entry-point tag for telemetry, e.g. `remix:image-card`. */
  source: string;
  /** Known only where the surface is scoped to a version (the model carousel). */
  sourceModelVersionId?: number;
  onAction?: () => void;
  /**
   * The menu became visible. Separate from `onAction` so a tour can put one
   * step on the button and the next on the options themselves.
   */
  onOpen?: () => void;
  /** `data-tour` for the dropdown, where a tour step describes the options. */
  tourTarget?: string;
  children: React.ReactNode;
  zIndex?: number;
}) {
  const { trackAction } = useTrackEvent();
  const { setBlockedTarget, running: tourRunning } = useTourContext();
  const options = getRemixOptions(image);
  const engineRefusal = getEngineRefusal(image);
  const remixApps = useRemixApps(image);
  const [openCount, setOpenCount] = useState(0);
  // Exactly one thing to offer: skip the menu and run it. A tour spotlighting
  // this menu teaches the menu, so while one is running it opens as usual rather
  // than skipping the step that describes it.
  // Remix apps live only in the menu, so while any exist the menu always opens.
  const soleOption =
    (tourTarget && tourRunning) || remixApps.length > 0 ? undefined : getSoleRemixOption(image);

  const track = (remixKind: 'edit' | 'video' | 'reuse') =>
    trackAction({
      type: 'Image_Remix_Click',
      details: {
        imageId: image.id,
        imageType: image.type,
        source,
        remixKind,
        sourceModelVersionId,
      },
    }).catch(() => undefined);

  const handleKind = (kind: RemixKind) => {
    track(kind);
    startRemix({ kind, image }).catch(showRemixError);
    onAction?.();
  };

  const handleReuse = () => {
    track('reuse');
    startPromptReuse(image).catch(showRemixError);
    onAction?.();
  };

  const runOption = (option: RemixOptionKey) =>
    option === 'reuse' ? handleReuse() : handleKind(option);

  // Latched: Mantine fires this on every open, while a tour advances a step at
  // a time, so reopening the menu must not move it on again.
  //
  // The fallback keeps a caller that only passes `onAction` unstuck. A menu
  // holding nothing but a disabled refusal has no item to click, so there an
  // `onAction` that only fires from an item would strand a tour step whose sole
  // exit is clicking through this button.
  const hasActionableItem = options.length > 0 || remixApps.length > 0;
  const announcedOpen = useRef(false);

  // The menu step hides its footer, so a menu holding nothing but a disabled refusal
  // would be a dead end. Reporting it blocked is what puts `Next` back on that step.
  // Latched so clearing only ever undoes this menu's own report, never another
  // component's (`FormFooter` reports `gen:submit` from the same slot).
  const reportedBlocked = useRef(false);
  const clearBlocked = () => {
    if (!reportedBlocked.current) return;
    reportedBlocked.current = false;
    setBlockedTarget(null);
  };
  useEffect(() => clearBlocked, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleOpen = () => {
    setOpenCount((count) => count + 1);
    if (announcedOpen.current) return;
    announcedOpen.current = true;
    if (tourTarget && !hasActionableItem) {
      reportedBlocked.current = true;
      setBlockedTarget(`[data-tour="${tourTarget}"]`);
    }
    if (!onOpen) {
      if (!hasActionableItem) onAction?.();
      return;
    }
    if (!tourTarget) return onOpen();
    // Mantine calls this from the state setter, before the dropdown commits, so
    // announcing the open straight away points a tour step at a target that is
    // not in the document yet — Joyride reads that as `TARGET_NOT_FOUND` and
    // skips the step it was meant to land on.
    waitForElement({ selector: `[data-tour="${tourTarget}"]`, interval: 50, timeout: 2000 })
      .catch(() => null)
      .then(() => onOpen());
  };

  // No Menu at all, not a disabled one: Menu.Target still toggles its own open
  // state, which would fire `onOpen` (a second tour advance) and leave the
  // button announcing a popup it never opens.
  if (soleOption && isValidElement<{ onClick?: (e: React.MouseEvent) => void }>(children)) {
    return cloneElement(children, {
      onClick: (e) => {
        children.props.onClick?.(e);
        runOption(soleOption);
      },
    });
  }

  return (
    <Menu
      withinPortal
      position="bottom-end"
      zIndex={zIndex ?? remixMenuZIndex}
      onOpen={handleOpen}
      onClose={clearBlocked}
    >
      <Menu.Target>{children}</Menu.Target>
      <Menu.Dropdown
        data-tour={tourTarget}
        className="w-[290px] p-1.5"
        onClick={(e) => {
          // These live inside RoutedDialogLink on the feed cards, which would
          // otherwise navigate to the image detail behind the menu.
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {engineRefusal && (
          <Menu.Item disabled>
            <Text size="xs">{engineRefusal}</Text>
          </Menu.Item>
        )}
        {options.map((key) => {
          const option =
            key === 'reuse'
              ? reuseOption
              : key === 'video' && image.type === 'video'
              ? videoFrameOption
              : kindLabels[key];
          return (
            <Menu.Item
              key={key}
              className="rounded-md px-2 py-2.5"
              leftSection={<OptionIcon option={option} />}
              onClick={() => runOption(key)}
            >
              <OptionLabel option={option} />
            </Menu.Item>
          );
        })}
        {remixApps.length > 0 && (
          <RemixAppsSection
            apps={remixApps}
            imageId={image.id}
            openCount={openCount}
            onRun={onAction}
          />
        )}
      </Menu.Dropdown>
    </Menu>
  );
}
