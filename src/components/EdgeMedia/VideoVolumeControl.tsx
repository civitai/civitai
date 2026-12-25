import { IconVolume, IconVolumeOff } from '@tabler/icons-react';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { HoverCard } from '~/components/MantineOverlays';
import styles from './EdgeVideo.module.scss';

/** The mute button with its volume slider on hover, shared by the custom strip and the loop player's bar. */
export function VideoVolumeControl({
  muted,
  volume,
  onToggleMuted,
  onVolumeChange,
  buttonClassName,
  size = 'lg',
  radius = 'xl',
}: {
  muted: boolean;
  volume: number;
  onToggleMuted: () => void;
  onVolumeChange: (value: number) => void;
  buttonClassName: string;
  size?: 'md' | 'lg';
  radius?: 'xl' | 'sm';
}) {
  return (
    <HoverCard position="top" offset={2} openDelay={0} closeDelay={100} withinPortal={false}>
      <HoverCard.Target>
        <LegacyActionIcon
          onClick={onToggleMuted}
          className={buttonClassName}
          variant="light"
          size={size}
          radius={radius}
          aria-label={muted || volume === 0 ? 'Unmute' : 'Mute'}
        >
          {muted || volume === 0 ? <IconVolumeOff size={16} /> : <IconVolume size={16} />}
        </LegacyActionIcon>
      </HoverCard.Target>
      <HoverCard.Dropdown
        className={styles.volumeDropdown}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          type="range"
          aria-label="Volume"
          aria-orientation="vertical"
          className={styles.volumeSlider}
          min="0"
          max="1"
          step="0.05"
          value={muted ? 0 : volume}
          onChange={(e) => onVolumeChange(e.currentTarget.valueAsNumber)}
        />
      </HoverCard.Dropdown>
    </HoverCard>
  );
}
