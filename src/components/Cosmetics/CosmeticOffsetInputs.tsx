import type { MantineSize } from '@mantine/core';
import { Group, NumberInput } from '@mantine/core';
import type { CosmeticOffsets } from '~/server/schema/creator-shop.schema';

const SIDES = ['top', 'bottom', 'left', 'right'] as const;
type Side = (typeof SIDES)[number];

/** A frame's per-edge fit, in whole pixels within ±`limit`. */
export function CosmeticOffsetInputs({
  value,
  onChange,
  limit,
  size,
  disabled,
  lockedSides = [],
}: {
  value: CosmeticOffsets;
  onChange: (side: Side, px: number) => void;
  limit: number;
  size?: MantineSize;
  disabled?: boolean;
  /** Sides a moderator set, which the creator cannot change. */
  lockedSides?: readonly Side[];
}) {
  return (
    <Group gap={size === 'xs' ? 'xs' : undefined} grow>
      {SIDES.map((side) => (
        <NumberInput
          key={side}
          size={size}
          label={side.charAt(0).toUpperCase() + side.slice(1)}
          min={-limit}
          max={limit}
          step={1}
          allowDecimal={false}
          suffix="px"
          value={value[side]}
          disabled={disabled || lockedSides.includes(side)}
          description={lockedSides.includes(side) ? 'Set by a moderator' : undefined}
          onChange={(v) =>
            onChange(
              side,
              typeof v === 'number' ? Math.max(-limit, Math.min(limit, Math.round(v))) : 0
            )
          }
        />
      ))}
    </Group>
  );
}
