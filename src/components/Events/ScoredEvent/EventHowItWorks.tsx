import { Text } from '@mantine/core';
import type { ReactNode } from 'react';

export type EventStep = { title: string; description: string };

/** The numbered "how it works" steps of an event, as a row on wide screens and a stack on phones. */
export function EventHowItWorks({ steps }: { steps: EventStep[] }) {
  return (
    <ol className="m-0 grid list-none gap-3 p-0 @md:grid-cols-3" aria-label="How it works">
      {steps.map((step, i) => (
        <li key={step.title} className="flex gap-3">
          <span
            aria-hidden
            className="grid size-8 flex-none place-items-center rounded-full bg-white/10 text-base font-extrabold"
          >
            {i + 1}
          </span>
          <div className="min-w-0">
            <Text fw={700}>{step.title}</Text>
            <Text size="sm" c="gray.3">
              {step.description}
            </Text>
          </div>
        </li>
      ))}
    </ol>
  );
}

// The art is its own block above the content on phones: a background there would hide it.
export function EventJoinHero({
  art,
  eyebrow,
  title,
  description,
  steps,
  children,
}: {
  art: ReactNode;
  eyebrow: string;
  title: string;
  description: string;
  steps: EventStep[];
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col">
      <div className="relative @md:min-h-[480px]">
        <div className="relative aspect-[4/3] w-full overflow-hidden @md:absolute @md:inset-0 @md:aspect-auto">
          {art}
          <div
            aria-hidden
            className="absolute inset-0 hidden @md:block"
            style={{
              background:
                'linear-gradient(to right, var(--mantine-color-indigo-9) 25%, color-mix(in srgb, var(--mantine-color-indigo-9) 70%, transparent) 50%, transparent 70%)',
            }}
          />
        </div>
        <div className="relative flex flex-col gap-3 p-4 @md:max-w-[620px] @md:p-6">
          <Text size="xs" fw={700} tt="uppercase" lts={0.5} c="gray.3">
            {eyebrow}
          </Text>
          <h2 className="m-0 text-2xl font-extrabold leading-tight @md:text-3xl">{title}</h2>
          <Text c="gray.3">{description}</Text>
          {children}
        </div>
      </div>
      <div className="p-4">
        <EventHowItWorks steps={steps} />
      </div>
    </div>
  );
}
