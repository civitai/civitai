import { Button, Group, Modal, SimpleGrid, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconCircleOff, IconSparkles } from '@tabler/icons-react';
import clsx from 'clsx';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { CornerCheck } from '~/components/Events/CornerCheck';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { ShowcaseHatPickerToggle } from '~/components/Events/ScoredEvent/ShowcaseHatToggle';
import { HatArt } from '~/components/Events/ScoredEvent/HatArt';
import type {
  EventDecorationData,
  EventDecorationFit,
} from '~/shared/constants/event-decoration.constants';
import {
  canPickShowcaseOrnament,
  isShowcaseLive,
  SHOWCASE_EVENT,
  SHOWCASE_ORNAMENT_EVENT,
} from '~/shared/constants/showcase-hat.constants';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/**
 * "Pick your showcase hat", while the showcase event runs; in the ornament event, the same for an
 * ornament. For a player who joined: the caller checks that. A hat shows on their avatar on
 * profiles, creator cards, comments and the roster; an ornament beside their name on the boards.
 */
export function ShowcaseHatButton({ event, color }: { event: string; color?: string }) {
  const isOrnament = event === SHOWCASE_ORNAMENT_EVENT;
  if (isOrnament ? !canPickShowcaseOrnament() : event !== SHOWCASE_EVENT.name || !isShowcaseLive())
    return null;
  return (
    <Button
      variant="light"
      color={color}
      radius="xl"
      leftSection={<IconSparkles size={16} />}
      onClick={() => dialogStore.trigger({ component: ShowcaseHatModal, props: { event, color } })}
      data-testid="showcase-hat-button"
    >
      {isOrnament ? 'Pick your showcase ornament' : 'Pick your showcase hat'}
    </Button>
  );
}

function ShowcaseHatModal({ event, color }: { event: string; color?: string }) {
  const dialog = useDialogContext();
  const utils = trpc.useUtils();
  const isOrnament = event === SHOWCASE_ORNAMENT_EVENT;
  const { data: hats } = trpc.event.getMyHats.useQuery({ event }, { enabled: !isOrnament });
  const { data: ornaments } = trpc.treeFarm.getMyShowcaseOrnaments.useQuery(undefined, {
    enabled: isOrnament,
  });
  const { data: current } = trpc.event.getMyShowcaseHat.useQuery({ event });
  const { mutate, isPending, variables } = trpc.event.setShowcaseHat.useMutation({
    onSuccess: async (result) => {
      utils.event.getMyShowcaseHat.setData({ event }, result);
      // An ornament is never on the avatar: it shows only on the boards.
      if (isOrnament) return utils.treeFarm.getLeaderboard.invalidate();
      await Promise.all([
        utils.user.getCreator.invalidate(),
        utils.userProfile.get.invalidate(),
        utils.event.getTeamRoster.invalidate(),
        utils.event.getMyShowcaseHatArt.invalidate({ event }),
      ]);
    },
    onError: (error) => showErrorNotification({ title: 'Could not save', error }),
  });

  // One tile per design: a player can hold the same hat twice.
  const designs: { cosmeticId: number; name: string; url: string; fit?: EventDecorationFit }[] =
    isOrnament
      ? (ornaments ?? []).flatMap(({ cosmeticId, name, url }) =>
          url ? [{ cosmeticId, name, url }] : []
        )
      : [
          ...new Map(
            (hats ?? []).flatMap((h) => {
              const data = h.data as EventDecorationData;
              return data?.url
                ? [[h.cosmeticId, { cosmeticId: h.cosmeticId, name: h.name, ...data }] as const]
                : [];
            })
          ).values(),
        ];
  const pending = isPending ? variables?.cosmeticId : undefined;
  const pick = current?.pick ?? null;
  // Nothing to show on the default: they have not placed a hat yet (and have not switched it off).
  const noDefaultHat =
    !!current && !current.off && current.pick === null && current.showing === null;

  return (
    <Modal
      {...dialog}
      title={isOrnament ? 'Pick your showcase ornament' : 'Pick your showcase hat'}
      size="lg"
      radius="md"
    >
      <Stack gap="md">
        {/* First in the body, under the title, and out of the title's <h2>. */}
        <Text size="sm" c="dimmed">
          {isOrnament
            ? 'It shows beside your name on the Celebration Board.'
            : 'It shows on your avatar on your profile, your creator card, your comments and the team roster until the event ends. It stays on your content too.'}
        </Text>
        {!isOrnament && <ShowcaseHatPickerToggle />}
        <SimpleGrid cols={{ base: 3, xs: 4 }} spacing="sm">
          <Tile
            selected={pick === null && !current?.off}
            busy={pending === null}
            disabled={isPending || !current}
            onClick={() => mutate({ event, cosmeticId: null })}
            label="Automatic"
            testId="showcase-hat-auto"
          >
            <div className="grid aspect-square w-full place-items-center rounded-md bg-gray-1 px-2 text-center dark:bg-dark-7">
              <Text size="xs" c="dimmed">
                {isOrnament
                  ? 'Your first ornament'
                  : noDefaultHat
                  ? 'No hat until you place one'
                  : 'Your top hat'}
              </Text>
            </div>
          </Tile>
          {isOrnament && (
            <Tile
              selected={!!current?.off}
              busy={isPending && variables?.off === true}
              disabled={isPending || !current}
              onClick={() => mutate({ event, off: true })}
              label="None"
              testId="showcase-hat-off"
            >
              <div className="grid aspect-square w-full place-items-center rounded-md bg-gray-1 dark:bg-dark-7">
                <IconCircleOff size={32} stroke={1.5} className="text-dimmed" aria-hidden />
              </div>
            </Tile>
          )}
          {designs.map((hat) => (
            <Tile
              key={hat.cosmeticId}
              selected={pick === hat.cosmeticId}
              busy={pending === hat.cosmeticId}
              disabled={isPending || !current}
              onClick={() => mutate({ event, cosmeticId: hat.cosmeticId })}
              label={hat.name}
              testId="showcase-hat-option"
            >
              <HatArt url={hat.url} fit={hat.fit} color={color} width={192} />
            </Tile>
          ))}
        </SimpleGrid>
        <Group justify="flex-end">
          <Button onClick={dialog.onClose} data-testid="showcase-hat-done">
            Done
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function Tile({
  selected,
  busy,
  disabled,
  onClick,
  label,
  testId,
  children,
}: {
  selected: boolean;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
  label: string;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <UnstyledButton
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
      className={clsx(
        // A card in every state; selection recolours its border, which sits inside the tile and
        // so is never clipped by the modal's scroll area the way an outline was.
        'relative flex flex-col gap-1.5 rounded-lg border-2 border-solid bg-white p-1.5 transition-opacity dark:bg-dark-6',
        selected ? 'border-blue-5' : 'border-gray-3 dark:border-dark-4',
        busy && 'opacity-60',
        disabled && !busy && 'cursor-default'
      )}
      data-testid={testId}
    >
      {children}
      {selected && <CornerCheck color="blue" />}
      <Text size="xs" truncate ta="center" fw={selected ? 700 : 400}>
        {label}
      </Text>
    </UnstyledButton>
  );
}
