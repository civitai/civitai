import { Button } from '@mantine/core';
import { ShellButton } from '~/components/AppLayout/ShellDs/ShellDs';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

export function ConsentFooterButton({
  onClick,
  children,
}: {
  onClick: () => void;
  children: string;
}) {
  const features = useFeatureFlags();

  if (features.shellDesignSystemMarkup)
    return (
      <ShellButton
        onClick={onClick}
        className="px-2.5 @max-sm:px-1"
        size="xs"
        variant="subtle-gray"
      >
        {children}
      </ShellButton>
    );

  return (
    <Button
      onClick={onClick}
      className="px-2.5 @max-sm:px-1"
      size="xs"
      variant="subtle"
      color="gray"
    >
      {children}
    </Button>
  );
}
