import { Text } from '@mantine/core';
import type { ReactNode } from 'react';

export function Stat({
  label,
  active,
  color,
  children,
}: {
  label: string;
  active: boolean;
  color?: string;
  children: ReactNode;
}) {
  return (
    <div
      className="flex min-w-0 flex-col items-center gap-0.5 py-1.5"
      data-active={active || undefined}
    >
      <span
        className="text-base font-extrabold tabular-nums leading-5"
        style={active ? { boxShadow: `inset 0 -2px 0 ${color ?? 'currentColor'}` } : undefined}
      >
        {children}
      </span>
      <Text size="10px" c="dimmed" tt="uppercase" fw={700} lts={0.4}>
        {label}
      </Text>
    </div>
  );
}
