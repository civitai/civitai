import { Anchor, Button, Group, Stack, Text } from '@mantine/core';
import { useEffect, useState } from 'react';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { CosmeticOffsetInputs } from '~/components/Cosmetics/CosmeticOffsetInputs';
import {
  avatarVisiblePercent,
  FRAME_MEASURE_SIZE,
  FRAME_VISIBLE_STANDARD,
} from '~/components/CreatorShop/Review/frame-coverage';
import { decorationFrameBox } from '~/components/UserAvatar/decoration-frame.util';
import type { CosmeticOffsets } from '~/server/schema/creator-shop.schema';
import { MODERATOR_OFFSET_LIMIT } from '~/server/schema/creator-shop.schema';

/** Null until measured, and stays null if the image can't be read back (a tainted canvas). */
function useAvatarVisiblePercent(artUrl: string | null, offsets: CosmeticOffsets | null) {
  const [percent, setPercent] = useState<number | null>(null);
  const key = JSON.stringify(offsets);

  useEffect(() => {
    setPercent(null);
    if (!artUrl) return;
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (cancelled) return;
      try {
        const canvas = document.createElement('canvas');
        canvas.width = FRAME_MEASURE_SIZE;
        canvas.height = FRAME_MEASURE_SIZE;
        const context = canvas.getContext('2d');
        if (!context) return;
        const box = decorationFrameBox(FRAME_MEASURE_SIZE, offsets ? { offsets } : null);
        context.drawImage(img, box.left, box.top, box.width, box.height);
        const { data } = context.getImageData(0, 0, FRAME_MEASURE_SIZE, FRAME_MEASURE_SIZE);
        setPercent(avatarVisiblePercent(data, FRAME_MEASURE_SIZE));
      } catch {
        setPercent(null);
      }
    };
    // Without `optimized` the CDN serves a JPEG, which has no alpha: every frame would read 0%.
    img.src = getEdgeUrl(artUrl, { width: 320, optimized: true });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artUrl, key]);

  return percent;
}

export function FrameFitPanel({
  artUrl,
  value,
  onChange,
  changed,
  editable,
  saving,
  onSave,
  onReset,
}: {
  artUrl: string | null;
  value: CosmeticOffsets;
  onChange: (value: CosmeticOffsets) => void;
  changed: boolean;
  editable: boolean;
  saving: boolean;
  onSave: () => void;
  onReset: () => void;
}) {
  const visible = useAvatarVisiblePercent(artUrl, value);
  const belowStandard = visible != null && visible < FRAME_VISIBLE_STANDARD;

  return (
    <Stack gap={8} pt={4}>
      {visible != null && (
        <Text size="sm" fw={600} c={belowStandard ? 'red' : 'dimmed'}>
          {visible}% of the avatar shows through.{' '}
          {belowStandard
            ? `Below the ${FRAME_VISIBLE_STANDARD}% standard.`
            : `The standard is ${FRAME_VISIBLE_STANDARD}% or more.`}
        </Text>
      )}
      <Group gap={8} align="baseline">
        <Text fw={700} className="flex-1">
          Fit adjustment
        </Text>
        {changed && (
          <Anchor component="button" type="button" size="xs" underline="always" onClick={onReset}>
            Undo changes
          </Anchor>
        )}
      </Group>
      <CosmeticOffsetInputs
        size="xs"
        value={value}
        onChange={(side, px) => onChange({ ...value, [side]: px })}
        limit={MODERATOR_OFFSET_LIMIT}
        disabled={!editable}
      />
      {editable ? (
        <Button size="compact-sm" disabled={!changed} loading={saving} onClick={onSave}>
          Save fit
        </Button>
      ) : (
        <Text size="xs" c="dimmed">
          Archived items cannot be adjusted.
        </Text>
      )}
      <Text size="xs" c="dimmed">
        Pixels per edge at {FRAME_MEASURE_SIZE}px. Negative pushes the frame outward.
      </Text>
    </Stack>
  );
}
