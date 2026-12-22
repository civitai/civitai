import {
  Alert,
  Anchor,
  Button,
  Center,
  Code,
  Container,
  Divider,
  Group,
  Loader,
  Paper,
  Stack,
  Switch,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { isEqual } from 'lodash-es';
import { useRouter } from 'next/router';
import { useState } from 'react';
import { NotFound } from '~/components/AppLayout/NotFound';
import type { CosmeticData } from '~/components/Cosmetics/CosmeticDataFields';
import { CosmeticDataFields } from '~/components/Cosmetics/CosmeticDataFields';
import { fromUtcInput, toUtcInput } from '~/components/Cosmetics/cosmetic-window';
import type { HatFitChanges } from '~/components/Cosmetics/EventDecoration/event-decoration-placement';
import { HatFitEditor } from '~/components/Cosmetics/EventDecoration/HatFitEditor';
import { CosmeticPreview } from '~/components/CosmeticShop/CosmeticPreview';
import { Meta } from '~/components/Meta/Meta';
import { NextLink } from '~/components/NextLink/NextLink';
import type { PatchCosmeticInput } from '~/server/schema/cosmetic.schema';
import { editableCosmeticDataKeys } from '~/server/schema/cosmetic.schema';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { CosmeticFlag } from '~/shared/constants/cosmetic-flags.constants';
import { isEventDecorationData } from '~/shared/constants/event-decoration.constants';
import { Flags } from '~/shared/utils/flags';
import { CosmeticType } from '~/shared/utils/prisma/enums';
import type { CosmeticGetById } from '~/types/router';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export const getServerSideProps = createServerSideProps({ requireModerator: true });

export default function CosmeticEditPage() {
  const router = useRouter();
  const id = Number(router.query.id);
  const enabled = Number.isInteger(id) && id > 0;
  const queryUtils = trpc.useUtils();
  const { data: cosmetic, isLoading } = trpc.cosmetic.getById.useQuery({ id }, { enabled });
  const { data: shopItems, isLoading: loadingShopItems } =
    trpc.cosmetic.getShopItemStatuses.useQuery({ id }, { enabled });
  const saveFit = trpc.cosmetic.updateEventHatFit.useMutation({
    async onSuccess(saved) {
      // getById reads a replica, which may not have the save yet.
      queryUtils.cosmetic.getById.setData({ id }, (current) =>
        current ? { ...current, data: saved.data as typeof current.data } : current
      );
      await queryUtils.cosmetic.getPaged.invalidate();
      showSuccessNotification({ message: 'Saved. Cards wearing this hat show it now.' });
    },
    onError: (error) =>
      showErrorNotification({ title: 'Could not save the hat', error: new Error(error.message) }),
  });

  const setDefault = trpc.cosmetic.setDefault.useMutation({
    async onSuccess(saved) {
      queryUtils.cosmetic.getById.setData({ id }, (current) =>
        current ? { ...current, flags: saved.flags } : current
      );
      await queryUtils.cosmetic.getPaged.invalidate();
    },
    onError: (error) =>
      showErrorNotification({ title: 'Could not save', error: new Error(error.message) }),
  });

  if (isLoading || loadingShopItems)
    return (
      <Center p="xl">
        <Loader />
      </Center>
    );
  if (!cosmetic) return <NotFound />;

  const hat =
    isEventDecorationData(cosmetic.data) && cosmetic.data.type === 'hat' ? cosmetic.data : null;
  // A creator's cosmetic with a shop item changes through that item, which keeps its history.
  const creatorItem = cosmetic.createdById != null && !!shopItems?.length;

  return (
    <>
      <Meta title={`Edit ${cosmetic.name}`} deIndex />
      <Container size="lg">
        <Stack gap="lg">
          <Stack gap={0}>
            <Anchor component={NextLink} href="/moderator/cosmetic-store/cosmetics" size="sm">
              All cosmetics
            </Anchor>
            <Title order={1}>{cosmetic.name}</Title>
            <Text size="sm" c="dimmed">
              {cosmetic.type} · #{cosmetic.id}
              {hat && ` · ${hat.event}${hat.team ? ` · ${hat.team}` : ''}`}
            </Text>
          </Stack>
          {cosmetic.type === CosmeticType.SidebarBackground && cosmetic.createdById == null && (
            <Switch
              label="Default (free for everyone)"
              description="Offered in every profile's sidebar background picker, and granted when someone equips it"
              checked={Flags.hasFlag(cosmetic.flags, CosmeticFlag.Default)}
              disabled={setDefault.isPending}
              onChange={(event) =>
                setDefault.mutate({ id, isDefault: event.currentTarget.checked })
              }
            />
          )}
          <CosmeticForm
            // Remount after a save so the form starts again from what was stored.
            key={JSON.stringify([
              cosmetic.name,
              cosmetic.description,
              cosmetic.data,
              cosmetic.availableStart,
              cosmetic.availableEnd,
            ])}
            cosmetic={cosmetic}
            creatorItem={creatorItem}
            shopItems={shopItems ?? []}
            dataKeys={hat ? [] : editableCosmeticDataKeys(cosmetic.type)}
          />
          {hat && (
            <HatFitEditor
              key={JSON.stringify(hat.fit ?? {})}
              hat={hat}
              saving={saveFit.isPending}
              onSave={(fit: HatFitChanges) => saveFit.mutate({ id, fit })}
            />
          )}
        </Stack>
      </Container>
    </>
  );
}

type EditableCosmetic = NonNullable<CosmeticGetById>;

function CosmeticForm({
  cosmetic,
  creatorItem,
  shopItems,
  dataKeys,
}: {
  cosmetic: EditableCosmetic;
  creatorItem: boolean;
  shopItems: { id: number; status: string }[];
  dataKeys: string[];
}) {
  const queryUtils = trpc.useUtils();
  const stored = (cosmetic.data ?? {}) as CosmeticData;
  const initial = {
    name: cosmetic.name,
    description: cosmetic.description ?? '',
    start: toUtcInput(cosmetic.availableStart),
    end: toUtcInput(cosmetic.availableEnd),
  };
  const [fields, setFields] = useState(initial);
  const [data, setData] = useState<CosmeticData>(() =>
    Object.fromEntries(dataKeys.filter((key) => key in stored).map((key) => [key, stored[key]]))
  );
  const contentEditable = !creatorItem;

  const patch = trpc.cosmetic.patch.useMutation({
    async onSuccess(saved) {
      // getById reads a replica, which may not have the save yet.
      queryUtils.cosmetic.getById.setData({ id: cosmetic.id }, (current) =>
        current ? { ...current, ...saved, data: saved.data as typeof current.data } : current
      );
      await queryUtils.cosmetic.getPaged.invalidate();
      showSuccessNotification({ message: 'Saved' });
    },
    onError: (error) =>
      showErrorNotification({ title: 'Could not save', error: new Error(error.message) }),
  });

  // Only what the moderator changed is sent: an untouched window is never re-rounded to the minute.
  const input: PatchCosmeticInput = { id: cosmetic.id, type: cosmetic.type };
  if (fields.name.trim() !== initial.name) input.name = fields.name.trim();
  if (fields.description !== initial.description) input.description = fields.description || null;
  if (fields.start !== initial.start) input.availableStart = fromUtcInput(fields.start);
  if (fields.end !== initial.end) input.availableEnd = fromUtcInput(fields.end);
  const set = Object.fromEntries(
    Object.entries(data).filter(
      ([key, value]) => value !== undefined && !isEqual(stored[key], value)
    )
  );
  const unset = dataKeys.filter((key) => key in stored && data[key] === undefined);
  if (Object.keys(set).length || unset.length) input.data = { set, unset };
  const dirty = Object.keys(input).length > 2;

  const draft = {
    ...cosmetic,
    name: fields.name,
    data: { ...stored, ...data } as EditableCosmetic['data'],
  };

  return (
    <Stack gap="md">
      {creatorItem && (
        <Alert color="blue" title="Made by a creator">
          Its name, description and artwork change through its shop item in the Creator Shop review
          queue, which keeps the review history:{' '}
          {shopItems.map((item, i) => (
            <span key={item.id}>
              {i > 0 && ', '}
              <Anchor
                component={NextLink}
                href={`/moderator/creator-shop?status=${item.status}&item=${item.id}`}
              >
                item #{item.id} ({item.status})
              </Anchor>
            </span>
          ))}
          . Only its availability window changes here.
        </Alert>
      )}
      <Group align="flex-start" grow>
        <Stack gap="sm">
          <TextInput
            label="Name"
            value={fields.name}
            disabled={!contentEditable}
            onChange={(e) => setFields({ ...fields, name: e.currentTarget.value })}
          />
          <Textarea
            label="Description"
            value={fields.description}
            disabled={!contentEditable}
            autosize
            minRows={2}
            onChange={(e) => setFields({ ...fields, description: e.currentTarget.value })}
          />
          <Group grow>
            <TextInput
              type="datetime-local"
              label="Available from (UTC)"
              value={fields.start}
              onChange={(e) => setFields({ ...fields, start: e.currentTarget.value })}
            />
            <TextInput
              type="datetime-local"
              label="Available until (UTC)"
              value={fields.end}
              onChange={(e) => setFields({ ...fields, end: e.currentTarget.value })}
            />
          </Group>
          {contentEditable && dataKeys.length > 0 && (
            <>
              <Divider label="Appearance" labelPosition="left" />
              <CosmeticDataFields
                type={cosmetic.type}
                keys={dataKeys}
                value={data}
                onChange={setData}
              />
            </>
          )}
          <Group justify="flex-end">
            <Button
              variant="default"
              disabled={!dirty}
              onClick={() => {
                setFields(initial);
                setData(
                  Object.fromEntries(
                    dataKeys.filter((key) => key in stored).map((key) => [key, stored[key]])
                  )
                );
              }}
            >
              Reset
            </Button>
            <Button disabled={!dirty} loading={patch.isPending} onClick={() => patch.mutate(input)}>
              Save
            </Button>
          </Group>
        </Stack>
        <Stack gap="sm">
          <Paper withBorder p="sm" radius="md">
            <CosmeticPreview cosmetic={draft} sidebarSizingGuide />
          </Paper>
          <Text size="sm" fw={500}>
            Stored data
          </Text>
          <Code block>{JSON.stringify(stored, null, 2)}</Code>
        </Stack>
      </Group>
    </Stack>
  );
}
