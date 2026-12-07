// `Image.nsfwAxes`: one integer, one-hot per group, so a group with a value has exactly one bit set
// and an empty group has none. NULL: not rated by an axis-capable rater.
export const NSFW_AXES_GROUPS = {
  sexual: { offset: 0, size: 5 },
  violence: { offset: 5, size: 5 },
  language: { offset: 10, size: 3 },
  sexualHighWater: { offset: 13, size: 5 },
} as const;
type Group = keyof typeof NSFW_AXES_GROUPS;
/** Bit 18: set by a moderator. Covers the whole value: a scan changes no group of it. */
export const MODERATOR_BIT = 1 << 18;

export type NsfwAxes = Record<Group, number | null> & { moderator: boolean };

export function packNsfwAxes(axes: NsfwAxes): number {
  let value = axes.moderator ? MODERATOR_BIT : 0;
  for (const [group, { offset, size }] of Object.entries(NSFW_AXES_GROUPS)) {
    const level = axes[group as Group];
    if (level === null) continue;
    if (!Number.isInteger(level) || level < 0 || level >= size)
      throw new Error(`${group} level out of range: ${level}`);
    value |= 1 << (offset + level);
  }
  return value;
}

export function unpackNsfwAxes(value: number | null): NsfwAxes | null {
  if (value === null) return null;
  const axes = { moderator: (value & MODERATOR_BIT) !== 0 } as NsfwAxes;
  for (const [group, { offset, size }] of Object.entries(NSFW_AXES_GROUPS)) {
    const bits = (value >> offset) & ((1 << size) - 1);
    if (bits & (bits - 1)) throw new Error(`${group} has more than one bit set: ${value}`);
    axes[group as Group] = bits ? Math.log2(bits) : null;
  }
  return axes;
}
