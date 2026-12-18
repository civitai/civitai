import { Menu } from '~/components/MantineOverlays';
import { IconDownload, IconHeart, IconThumbDown, IconThumbUp, IconWand } from '@tabler/icons-react';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useState } from 'react';

import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { GeneratedItemWorkflowMenu } from '~/components/generation_v2/GeneratedItemWorkflowMenu';
import { useMenuSheet } from '~/components/Drawer/useMenuSheet';
import { GeneratedOutputRemixMenu } from '~/components/ImageGeneration/GeneratedOutputRemixMenu';
import { useGeneratedItemWorkflows } from '~/components/generation_v2/hooks/useGeneratedItemWorkflows';
import type { BlobData } from '~/shared/orchestrator/workflow-data';
import { downloadOutput } from '~/components/ImageGeneration/utils/output-download';
import { showErrorNotification } from '~/utils/notifications';

import classes from './GeneratedImage.module.css';

/** Saves the output to the device, under its own id. */
export function useDownloadOutput(output: BlobData) {
  const [downloading, setDownloading] = useState(false);
  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      await downloadOutput(output);
    } catch (e) {
      showErrorNotification({
        title: 'Download failed',
        error: e instanceof Error ? e : new Error('Unknown error'),
      });
    } finally {
      setDownloading(false);
    }
  };
  return { downloading, handleDownload };
}

export function GeneratedOutputActions({
  output,
  state,
  isLightbox,
  compact,
  infoSlot,
  onToggleFavorite,
  onToggleFeedback,
}: {
  output: BlobData;
  state: { favorite?: boolean; feedback?: string };
  isLightbox?: boolean;
  /** A tile in the mobile generator: four actions, the rest in its menu and the lightbox. */
  compact?: boolean;
  infoSlot?: ReactNode;
  onToggleFavorite: (value: boolean) => void;
  onToggleFeedback: (feedback: 'liked' | 'disliked') => void;
}) {
  const { groups } = useGeneratedItemWorkflows({
    outputType: output.mediaType,
    ecosystemKey: output.ecosystemKey,
  });
  const hasWorkflows = output.canUse('derive') && groups.some((g) => g.workflows.length > 0);
  const { downloading, handleDownload } = useDownloadOutput(output);
  const improveSheet = useMenuSheet();

  return (
    <ActionsFooter end={infoSlot && !compact ? infoSlot : undefined}>
      <LegacyActionIcon
        size="md"
        className={state.favorite ? classes.favoriteButton : undefined}
        variant={state.favorite ? 'light' : 'subtle'}
        color={state.favorite ? 'red' : 'gray'}
        aria-label="Favorite"
        aria-pressed={!!state.favorite}
        onClick={() => onToggleFavorite(!state.favorite)}
      >
        <IconHeart size={16} />
      </LegacyActionIcon>

      <LegacyActionIcon
        size="md"
        variant={state.feedback === 'liked' ? 'light' : 'subtle'}
        color={state.feedback === 'liked' ? 'green' : 'gray'}
        aria-label="Like"
        aria-pressed={state.feedback === 'liked'}
        onClick={() => onToggleFeedback('liked')}
      >
        <IconThumbUp size={16} />
      </LegacyActionIcon>

      <LegacyActionIcon
        size="md"
        variant={state.feedback === 'disliked' ? 'light' : 'subtle'}
        color={state.feedback === 'disliked' ? 'red' : 'gray'}
        aria-label="Dislike"
        aria-pressed={state.feedback === 'disliked'}
        onClick={() => onToggleFeedback('disliked')}
      >
        <IconThumbDown size={16} />
      </LegacyActionIcon>

      {hasWorkflows && (
        <Menu
          zIndex={400}
          trigger="click-hover"
          openDelay={100}
          closeDelay={100}
          transitionProps={{ transition: 'fade', duration: 150 }}
          withinPortal
          position="top"
          withArrow
          {...improveSheet.menuProps}
        >
          <Menu.Target>
            <LegacyActionIcon size="md" aria-label="Improve">
              <IconWand size={16} />
            </LegacyActionIcon>
          </Menu.Target>
          <Menu.Dropdown
            className={
              improveSheet.dropdownClassName ??
              clsx(classes.improveMenu, classes.scrollableDropdown)
            }
          >
            <GeneratedItemWorkflowMenu image={output} workflowsOnly isLightbox={isLightbox} />
          </Menu.Dropdown>
          {improveSheet.backdrop}
        </Menu>
      )}

      {!compact && (
        <>
          <GeneratedOutputRemixMenu output={output} />

          <LegacyActionIcon
            size="md"
            onClick={handleDownload}
            loading={downloading}
            aria-label="Download"
          >
            <IconDownload size={16} />
          </LegacyActionIcon>
        </>
      )}
    </ActionsFooter>
  );
}

/** The footer's frame: its buttons, then `end` pushed to the far side. */
function ActionsFooter({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div className={clsx(classes.actionsFooter, 'flex w-full items-center')}>
      <div className="flex items-center gap-1">{children}</div>
      {end && (
        <>
          <div className="flex-1" />
          {end}
        </>
      )}
    </div>
  );
}

/**
 * An empty footer the height of `GeneratedOutputActions`, for a tile whose output hasn't landed
 * or isn't rendered yet: the tile is then as tall before as after, and nothing below it moves.
 */
export function GeneratedOutputActionsPlaceholder() {
  return (
    <div aria-hidden data-testid="output-actions-placeholder">
      <ActionsFooter>
        <LegacyActionIcon size="md" className="invisible" tabIndex={-1}>
          <IconHeart size={16} />
        </LegacyActionIcon>
      </ActionsFooter>
    </div>
  );
}
