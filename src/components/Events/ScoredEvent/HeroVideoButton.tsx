import { UnstyledButton } from '@mantine/core';
import { IconPlayerPlayFilled } from '@tabler/icons-react';
import { filmLength } from '~/components/Events/ScoredEvent/scored-event.utils';

// Over the art's subject: the whole art on a phone, the part right of the copy on wider screens.
export function HeroVideoButton({
  video,
  onClick,
}: {
  video: { id: string; title: string; duration?: number };
  onClick: () => void;
}) {
  const seconds = video.duration ?? 0;

  return (
    <UnstyledButton
      onClick={onClick}
      aria-label={`Watch the ${video.title} video`}
      className="group absolute inset-0 flex items-center justify-center @md:left-[56%]"
      data-testid="hero-video"
    >
      <span className="flex flex-col items-center gap-2">
        <span className="flex size-16 items-center justify-center rounded-full bg-white/90 text-dark-7 shadow-lg transition-transform group-hover:scale-110 group-focus-visible:scale-110 @sm:size-20">
          <IconPlayerPlayFilled size={32} />
        </span>
        <span className="rounded-full bg-dark-9/70 px-3 py-1 text-sm font-semibold text-white backdrop-blur-sm">
          {Number.isFinite(seconds) && Math.round(seconds) > 0
            ? `Watch · ${filmLength(seconds)}`
            : 'Watch'}
        </span>
      </span>
    </UnstyledButton>
  );
}
