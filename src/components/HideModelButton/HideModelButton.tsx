import { trpc } from '~/utils/trpc';
import type { ButtonProps } from '@mantine/core';
import { Button } from '@mantine/core';
import { Menu } from '~/components/MantineOverlays';
import { IconEye, IconEyeOff } from '@tabler/icons-react';
import type { MouseEventHandler } from 'react';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { useHiddenPreferencesData, useToggleHiddenPreferences } from '~/hooks/hidden-preferences';

import { useCurrentUser } from '~/hooks/useCurrentUser';
import { isViewer } from '~/utils/is-viewer';
import { showSuccessNotification } from '~/utils/notifications';

export function HideModelButton({ model, as = 'button', onToggleHide, ...props }: Props) {
  const currentUser = useCurrentUser();
  const utils = trpc.useUtils();

  const models = useHiddenPreferencesData().hiddenModels;
  const hiddenModels = models.filter((x) => x.hidden);
  const alreadyHiding = hiddenModels.some((x) => x.id === model.id);

  const toggleHiddenMutation = useToggleHiddenPreferences();

  const handleHideClick: MouseEventHandler<HTMLElement> = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!alreadyHiding) await utils.model.getAll.invalidate({ hidden: true }, { exact: false });
    toggleHiddenMutation.mutateAsync({ kind: 'model', data: [{ id: model.id }] }).then(() => {
      showSuccessNotification({
        title: `Model ${alreadyHiding ? 'unhidden' : 'hidden'}`,
        message: `This model will${alreadyHiding ? ' ' : ' not '}show up in your feed`,
      });
    });
    onToggleHide?.();
  };

  // An owner can't hide their own model, but can unhide one they hid before that was blocked.
  if (isViewer(currentUser, model.user.id) && !alreadyHiding) return null;

  return as === 'button' ? (
    <LoginRedirect reason="hide-content">
      <Button
        variant={alreadyHiding ? 'outline' : 'filled'}
        onClick={handleHideClick}
        loading={toggleHiddenMutation.isPending}
        {...props}
      >
        {alreadyHiding ? 'Unhide' : 'Hide'}
      </Button>
    </LoginRedirect>
  ) : (
    <LoginRedirect reason="hide-content">
      <Menu.Item
        onClick={handleHideClick}
        leftSection={
          alreadyHiding ? <IconEye size={16} stroke={1.5} /> : <IconEyeOff size={16} stroke={1.5} />
        }
      >
        {alreadyHiding ? 'Unhide ' : 'Hide '}this model
      </Menu.Item>
    </LoginRedirect>
  );
}

type Props = Omit<ButtonProps, 'onClick'> & {
  model: { id: number; user: { id: number } };
  as?: 'menu-item' | 'button';
  onToggleHide?: () => void;
};
