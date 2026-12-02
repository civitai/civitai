import {
  Anchor,
  Button,
  Checkbox,
  Divider,
  Group,
  Input,
  Paper,
  Progress,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  ThemeIcon,
  Title,
} from '@mantine/core';
import { HoverCard, Tooltip } from '~/components/MantineOverlays';
import { BountyEntryMode, BountyType, Currency } from '~/shared/utils/prisma/enums';
import { IconInfoCircle, IconQuestionMark, IconTrash } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import React, { useState } from 'react';
import * as z from 'zod';

import { BackButton, NavigateBack } from '~/components/BackButton/BackButton';
import { getBountyCurrency, getMainBountyAmount } from '~/components/Bounty/bounty.utils';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { ImageDropzone } from '~/components/Image/ImageDropzone/ImageDropzone';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { ImageMetaPopover } from '~/components/ImageMeta/ImageMeta';
import { useCFImageUpload } from '~/hooks/useCFImageUpload';
import { Form } from '~/libs/form/components/Form';
import { InputCheckbox } from '~/libs/form/inputs/InputCheckbox';
import { InputMultiFileUpload } from '~/libs/form/inputs/InputMultiFileUpload';
import { InputRTE } from '~/libs/form/inputs/InputRTE';
import { useForm } from '~/libs/form/hooks/useForm';
import { NumberInputWrapper } from '~/libs/form/components/NumberInputWrapper';
import { IMAGE_MIME_TYPE, VIDEO_MIME_TYPE, ZIP_MIME_TYPE } from '~/shared/constants/mime-types';
import type { BountyEntryFileMeta } from '~/server/schema/bounty-entry.schema';
import {
  bountyEntryFileSchema,
  upsertBountyEntryInputSchema,
} from '~/server/schema/bounty-entry.schema';
import type { BountyEntryGetById, BountyGetById } from '~/types/router';
import { showErrorNotification } from '~/utils/notifications';
import { formatKBytes } from '~/utils/number-helpers';
import { trpc } from '~/utils/trpc';
import { PoiAlert } from '~/components/PoiAlert/PoiAlert';
import { getFilesHash } from '~/client-utils/file-hashing';
import { FeatureIntroductionHelpButton } from '../FeatureIntroduction/FeatureIntroduction';
import { ImageMetaPopover2 } from '~/components/Image/Meta/ImageMetaPopover';
import { ReadOnlyAlert } from '~/components/ReadOnlyAlert/ReadOnlyAlert';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { DEFAULT_EDGE_IMAGE_WIDTH } from '~/server/common/constants';
// import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';

const dropzoneOptionsByModelType: Record<BountyType, string[] | Record<string, string[]>> = {
  ModelCreation: {
    'application/octet-stream': ['.ckpt', '.pt', '.safetensors', '.gguf', '.sft', '.bin', '.onnx'],
    'application/zip': ['.zip'],
    'application/x-yaml': ['.yaml', '.yml'],
  },
  LoraCreation: {
    'application/octet-stream': ['.ckpt', '.pt', '.safetensors', '.gguf', '.sft', '.bin'],
    'application/zip': ['.zip'],
    'application/x-yaml': ['.yaml', '.yml'],
  },
  EmbedCreation: {
    'application/octet-stream': ['.ckpt', '.pt', '.safetensors', '.gguf', '.sft', '.bin'],
    'application/zip': ['.zip'],
  },
  DataSetCreation: ZIP_MIME_TYPE,
  DataSetCaption: ZIP_MIME_TYPE,
  ImageCreation: [...IMAGE_MIME_TYPE, ...ZIP_MIME_TYPE],
  VideoCreation: [...VIDEO_MIME_TYPE, ...ZIP_MIME_TYPE],
  Other: ZIP_MIME_TYPE,
};

const formSchema = z
  .object({
    sampleFiles: z.array(bountyEntryFileSchema).optional(),
    bountyFiles: z.array(bountyEntryFileSchema).min(1),
    unlockAmount: z.number().int().min(1).optional(),
  })
  .merge(
    upsertBountyEntryInputSchema.omit({
      images: true,
      bountyId: true,
      files: true,
    })
  );

export function BountyEntryUpsertForm({ bountyEntry, bounty }: Props) {
  const router = useRouter();
  const features = useFeatureFlags();
  const { files: imageFiles, uploadToCF, removeImage } = useCFImageUpload();
  const queryUtils = trpc.useUtils();
  const [bountyEntryImages, setBountyEntryImages] = useState<BountyEntryGetById['images']>(
    bountyEntry?.images ?? []
  );
  const [ownershipAcknowledgement, setOwnershipAcknowledgement] = useState(false);
  const [validatingHash, setValidatingHash] = useState<{
    loading: boolean;
    progress: { [fileIndex: number]: number };
  }>({ loading: false, progress: {} });

  const currency = getBountyCurrency(bounty);
  const maxAmount = getMainBountyAmount(bounty);
  const openEntry = bounty.entryMode === BountyEntryMode.Open;

  const handleDropImages = async (droppedFiles: File[]) => {
    for (const file of droppedFiles) {
      uploadToCF(file);
    }
  };

  const form = useForm({
    schema: formSchema,
    defaultValues: {
      ...bountyEntry,
      bountyFiles: (bountyEntry?.files ?? [])
        .filter((file) => !!file.metadata.unlockAmount)
        .map((f) => ({ ...f, url: f.url || '' })),
      sampleFiles: (bountyEntry?.files ?? [])
        .filter((file) => !file.metadata.unlockAmount)
        .map((f) => ({ ...f, url: f.url || '' })),
      unlockAmount:
        (bountyEntry?.files ?? []).filter((file) => !!file.metadata.unlockAmount)[0]?.metadata
          .unlockAmount ?? 1,
    },
    shouldUnregister: false,
  });

  const bountyFiles = form.watch('bountyFiles');

  const [creating, setCreating] = useState(false);
  const bountyEntryUpsertMutation = trpc.bountyEntry.upsert.useMutation();
  const { mutateAsync: getModelsByHashMutation } = trpc.model.getModelsByHash.useMutation();

  const handleSubmit = ({
    bountyFiles,
    sampleFiles = [],
    unlockAmount,
    ...data
  }: z.infer<typeof formSchema>) => {
    const filteredImages = imageFiles.filter((file) => file.status === 'success');

    const files = [
      ...sampleFiles,
      ...bountyFiles.map((file) => ({
        ...file,
        metadata: {
          ...file.metadata,
          unlockAmount: openEntry ? unlockAmount : maxAmount,
          benefactorsOnly: openEntry ? file.metadata.benefactorsOnly : true,
        },
      })),
    ];

    bountyEntryUpsertMutation.mutate(
      {
        ...data,
        bountyId: bounty.id,
        images: [...bountyEntryImages.map((i, index) => ({ ...i, index })), ...filteredImages],
        shownImageIds: bountyEntry?.images.map((image) => image.id),
        files,
      },
      {
        async onSuccess() {
          await queryUtils.bounty.getEntries.invalidate({ id: bounty.id });
          await router.push(`/bounties/${bounty.id}`);
        },
        onError(error) {
          try {
            // If failed in the FE - TRPC error is a JSON string that contains an array of errors.
            const parsedError = JSON.parse(error.message);
            showErrorNotification({
              title: 'Failed to create or update bounty entry',
              error: parsedError,
            });
          } catch (e) {
            // Report old error as is:
            showErrorNotification({
              title: 'Failed to create or update bounty entry',
              error: new Error(error.message),
            });
          }
        },
      }
    );
  };

  const acceptedFileTypes =
    dropzoneOptionsByModelType[bounty.type] ?? dropzoneOptionsByModelType.Other;
  const images = [...bountyEntryImages, ...imageFiles];

  return (
    <Form form={form} onSubmit={handleSubmit}>
      <ReadOnlyAlert
        message={
          "Civitai is currently in read-only mode and you won't be able to publish or see changes made to this entry."
        }
      />
      <Stack gap="xl">
        <Group gap="md">
          <BackButton url={`/bounties/${bounty.id}`} />
          <Title className="inline-block">{bountyEntry ? 'Update' : 'Submit new'} entry</Title>
          <FeatureIntroductionHelpButton
            feature="bounty-submit-entry"
            contentSlug={['feature-introduction', 'bounty-submit-entry']}
          />
        </Group>
        {bounty.poi && <PoiAlert size="sm" />}
        <InputRTE
          name="description"
          label="Notes"
          editorSize="xl"
          labelProps={{ className: 'text-xl' }}
          description="Please describe your entry in detail. This will help participants understand what you are offering and how to use it."
          includeControls={['colors', 'formatting', 'heading', 'link', 'list']}
          stickyToolbar
        />
        <Input.Wrapper
          label="Example Images"
          labelProps={{ className: 'text-xl' }}
          description="Please add at least 1 image to your bounty entry. This will serve as a reference point for participants and will also be used as your cover image."
          withAsterisk
        >
          <ImageDropzone
            label="Drag & drop images here or click to browse"
            onDrop={handleDropImages}
            count={imageFiles.length}
            mt={5}
            accept={[...IMAGE_MIME_TYPE, ...VIDEO_MIME_TYPE]}
          />
        </Input.Wrapper>
        {images.length > 0 && (
          <SimpleGrid
            spacing="sm"
            cols={{
              base: 1,
              sm: 2,
              md: 4,
            }}
          >
            {bountyEntryImages.map((image) => (
              <Paper
                key={image.id}
                radius="sm"
                p={0}
                style={{ position: 'relative', overflow: 'hidden', height: 332 }}
                withBorder
              >
                <EdgeMedia
                  placeholder="empty"
                  src={image.url}
                  alt={undefined}
                  width={DEFAULT_EDGE_IMAGE_WIDTH}
                  style={{ objectFit: 'cover', height: '100%' }}
                />
                <div style={{ position: 'absolute', top: 12, right: 12 }}>
                  <LegacyActionIcon
                    variant="filled"
                    size="lg"
                    color="red"
                    onClick={() => {
                      setBountyEntryImages((current) => {
                        return current.filter((i) => i.id !== image.id);
                      });
                    }}
                  >
                    <IconTrash size={26} strokeWidth={2.5} />
                  </LegacyActionIcon>
                </div>
                {/* hasMeta is false whenever hideMeta is set, but this form is the
                    owner's own, and getMediaGenerationData serves the owner their
                    hidden prompt. */}
                {(image.hasMeta || image.hideMeta) && (
                  <div style={{ position: 'absolute', bottom: 12, right: 12 }}>
                    <ImageMetaPopover2 imageId={image.id} type={image.type}>
                      <LegacyActionIcon component="div" variant="light" color="dark" size="lg">
                        <IconInfoCircle color="white" strokeWidth={2.5} size={26} />
                      </LegacyActionIcon>
                    </ImageMetaPopover2>
                  </div>
                )}
              </Paper>
            ))}
            {imageFiles
              .slice()
              .reverse()
              .map((file) => (
                <Paper
                  key={file.url}
                  radius="sm"
                  p={0}
                  style={{ position: 'relative', overflow: 'hidden', height: 332 }}
                  withBorder
                >
                  {file.status === 'success' ? (
                    <>
                      <EdgeMedia
                        placeholder="empty"
                        src={file.url}
                        alt={file.name ?? undefined}
                        width={DEFAULT_EDGE_IMAGE_WIDTH}
                        style={{ objectFit: 'cover', height: '100%' }}
                      />
                      <div style={{ position: 'absolute', top: 12, right: 12 }}>
                        <LegacyActionIcon
                          variant="filled"
                          size="lg"
                          color="red"
                          onClick={() => removeImage(file.url)}
                        >
                          <IconTrash size={26} strokeWidth={2.5} />
                        </LegacyActionIcon>
                      </div>
                      {file.type === 'image' && (
                        <div style={{ position: 'absolute', bottom: 12, right: 12 }}>
                          <ImageMetaPopover meta={file.meta}>
                            <LegacyActionIcon variant="light" color="dark" size="lg">
                              <IconInfoCircle color="white" strokeWidth={2.5} size={26} />
                            </LegacyActionIcon>
                          </ImageMetaPopover>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <MediaHash {...file} />
                      <Progress.Root size="xl">
                        <Progress.Section
                          value={file.progress}
                          color={file.progress < 100 ? 'blue' : 'green'}
                          striped
                          animated
                        >
                          <Progress.Label>{Math.floor(file.progress)}%</Progress.Label>
                        </Progress.Section>
                      </Progress.Root>
                    </>
                  )}
                </Paper>
              ))}
          </SimpleGrid>
        )}
        <Group gap="md" align="flex-start" className="*:grow">
          <InputMultiFileUpload
            name="sampleFiles"
            label={
              <Group gap={8} wrap="nowrap">
                <Text size="xl">Sample Files</Text>
                <HoverCard width={300}>
                  <HoverCard.Target>
                    <ThemeIcon radius="xl" size="xs" color="gray">
                      <IconQuestionMark />
                    </ThemeIcon>
                  </HoverCard.Target>
                  <HoverCard.Dropdown>
                    <Stack gap={4}>
                      <Text size="md" c="yellow">
                        What&apos;s this?
                      </Text>
                      <Text size="sm">
                        Sample Files are files that you&apos;d like to share with Supporters
                        reviewing your entry that might help them get a better idea of what
                        you&apos;ve included with your bounty
                      </Text>
                    </Stack>
                  </HoverCard.Dropdown>
                </HoverCard>
              </Group>
            }
            orientation="vertical"
            labelProps={{ className: 'text-xl' }}
            dropzoneProps={{
              maxFiles: 10,
              accept: [...IMAGE_MIME_TYPE, ...ZIP_MIME_TYPE],
            }}
            renderItem={(file, onRemove) => {
              return (
                <Paper key={file.id} p={16} radius="md" w="100%" bg="dark.4">
                  <Stack>
                    <Group justify="space-between" wrap="nowrap">
                      <Stack gap={0}>
                        {bountyEntry && file.id ? (
                          <Anchor
                            href={`/api/download/attachments/${file.id}`}
                            lineClamp={1}
                            download
                          >
                            {file.name}
                          </Anchor>
                        ) : (
                          <Text size="sm" fw={500} lineClamp={1}>
                            {file.name}
                          </Text>
                        )}
                        <Text c="dimmed" size="xs">
                          {formatKBytes(file.sizeKB)}
                        </Text>
                      </Stack>
                      <Tooltip label="Remove">
                        <LegacyActionIcon
                          size="md"
                          color="red"
                          variant="light"
                          radius="xl"
                          onClick={onRemove}
                        >
                          <IconTrash size="1rem" />
                        </LegacyActionIcon>
                      </Tooltip>
                    </Group>
                    {/* <NumberInputWrapper
                      label="Unlock amount"
                      description="Only after this amount of awards is reached, the file will be unlocked. For sample files, it's always safest to use 0."
                      icon={<CurrencyIcon currency={currency} size={18} />}
                      format={currency !== Currency.BUZZ ? 'currency' : undefined}
                      currency={currency}
                      value={unlockAmount}
                      max={getMainBountyAmount(bounty)}
                      onChange={(value) => {
                        onUpdate({
                          ...file,
                          metadata: {
                            ...metadata,
                            unlockAmount: value,
                          },
                        });
                      }}
                    /> */}
                  </Stack>
                </Paper>
              );
            }}
          />
          <Stack gap={4}>
            <InputMultiFileUpload
              name="bountyFiles"
              onFilesValidate={async (files) => {
                if (
                  ![
                    BountyType.ModelCreation,
                    BountyType.LoraCreation,
                    BountyType.EmbedCreation,
                  ].some((t) => t === bounty.type)
                ) {
                  // Anything goes:
                  return { valid: true };
                }

                setValidatingHash({ loading: true, progress: {} });
                const hashes = await getFilesHash(files, (fileIndex, progress) => {
                  setValidatingHash((prev) => ({
                    ...prev,
                    progress: { ...prev.progress, [fileIndex]: progress },
                  }));
                });
                const existingModels = await getModelsByHashMutation({ hashes });
                setValidatingHash({ loading: false, progress: {} });

                if (existingModels.some((m) => m.ownedByOther)) {
                  return {
                    valid: false,
                    errors: [
                      'You cannot submit a model that already exists in the system and does not belong to your account',
                    ],
                  };
                }

                return { valid: true };
              }}
              label={
                <Group gap={8} wrap="nowrap">
                  <Text size="xl">Bounty Files</Text>
                  <HoverCard width={300}>
                    <HoverCard.Target>
                      <ThemeIcon radius="xl" size="xs" color="gray">
                        <IconQuestionMark />
                      </ThemeIcon>
                    </HoverCard.Target>
                    <HoverCard.Dropdown>
                      <Stack gap={4}>
                        <Text size="md" c="yellow">
                          What&apos;s this?
                        </Text>
                        <Text size="sm">
                          Bounty Files are the files that will be given to the Supporter when they
                          award you the bounty
                        </Text>
                      </Stack>
                    </HoverCard.Dropdown>
                  </HoverCard>
                </Group>
              }
              orientation="vertical"
              labelProps={{ size: 'xl', sx: { display: 'inline-flex', gap: 8 } }}
              dropzoneProps={{
                maxFiles: 10,
                accept: acceptedFileTypes,
                loading: validatingHash.loading,
              }}
              renderItem={(file, onRemove, onUpdate) => {
                const metadata = (file.metadata ?? {}) as BountyEntryFileMeta;
                // const currency = metadata.currency || getBountyCurrency(bounty);
                // const unlockAmount = metadata.unlockAmount || 0;

                return (
                  <Paper key={file.id} p={16} radius="md" w="100%" bg="dark.4">
                    <Stack>
                      <Group justify="space-between" wrap="nowrap">
                        <Stack gap={0}>
                          {bountyEntry && file.id ? (
                            <Anchor
                              href={`/api/download/attachments/${file.id}`}
                              lineClamp={1}
                              download
                            >
                              {file.name}
                            </Anchor>
                          ) : (
                            <Text size="sm" fw={500} lineClamp={1}>
                              {file.name}
                            </Text>
                          )}
                          <Text c="dimmed" size="xs">
                            {formatKBytes(file.sizeKB)}
                          </Text>
                        </Stack>
                        <Group>
                          {openEntry && (
                            <Tooltip label="Only people who award this entry will have access to this file">
                              <div>
                                <Switch
                                  label="Requires contribution"
                                  checked={metadata.benefactorsOnly}
                                  onChange={(event) =>
                                    onUpdate({
                                      ...file,
                                      metadata: {
                                        ...metadata,
                                        benefactorsOnly: event.currentTarget.checked,
                                      },
                                    })
                                  }
                                />
                              </div>
                            </Tooltip>
                          )}
                          <Tooltip label="Remove">
                            <LegacyActionIcon
                              size="md"
                              color="red"
                              variant="light"
                              radius="xl"
                              onClick={onRemove}
                            >
                              <IconTrash size="1rem" />
                            </LegacyActionIcon>
                          </Tooltip>
                        </Group>
                      </Group>
                      {/* <NumberInputWrapper
                        label="Unlock amount"
                        description="Only after this amount of awards is reached, the file will be unlocked. For sample files, it's always safest to use 0."
                        icon={<CurrencyIcon currency={currency} size={18} />}
                        format={currency !== Currency.BUZZ ? 'currency' : undefined}
                        currency={currency}
                        value={unlockAmount}
                        max={getMainBountyAmount(bounty)}
                        onChange={(value) => {
                          onUpdate({
                            ...file,
                            metadata: {
                              ...metadata,
                              unlockAmount: value,
                            },
                          });
                        }}
                      /> */}
                    </Stack>
                  </Paper>
                );
              }}
              showDropzoneStatus={false}
              withAsterisk
            />
            {validatingHash.loading && (
              <Stack gap="xs">
                <Text fw="bold">Validating files, this may take a while...</Text>
                {Object.keys(validatingHash.progress).length > 0 && (
                  <Stack gap="xs" w="100%">
                    {Object.entries(validatingHash.progress).map(([fileIndex, progress]) => (
                      <div key={fileIndex}>
                        <Text size="sm" c="dimmed">
                          File {parseInt(fileIndex) + 1}: {progress}%
                        </Text>
                        <Progress value={progress} size="sm" striped animated />
                      </div>
                    ))}
                  </Stack>
                )}
              </Stack>
            )}
          </Stack>
        </Group>
        {!bountyEntry && bountyFiles && bountyFiles.length > 0 && (
          <InputCheckbox name="ownRights" label="I own the rights to these files" mt="xs" />
        )}
        {openEntry && (
          <NumberInputWrapper
            name="unlockAmount"
            label="Unlock amount"
            description="Set a specific amount people have to award you before they can download your files. This only affects bounty files - sample files are always unlocked."
            labelProps={{ className: 'text-xl' }}
            leftSection={<CurrencyIcon currency={currency} size={18} />}
            format={currency !== Currency.BUZZ ? 'currency' : undefined}
            currency={currency}
            min={1}
            max={maxAmount}
          />
        )}
        {/* TODO.bounty: maybe bring this back once we have open entry bounties */}
        {/* <AlertWithIcon icon={<IconInfoCircle />} iconSize="md" mb={0}>
          {openEntry ? (
            <Text>
              In this bounty, any and all users can award you for your entry, even if they are not
              supporters. This means that even after the bounty ends, you can earn rewards. However,
              this also means that after a file is unlocked, even by providing a small amount of
              awards, anyone can download it.
            </Text>
          ) : (
            <Text>
              In this bounty, only people who are marked as supporters can award your entry. Because
              of this, the number of possible awards may be limited. You can set your files to only
              be available to those who give you awards and only unlocked after a certain amount of
              awards is reached.
            </Text>
          )}
        </AlertWithIcon> */}
        {!bountyEntry && (
          <>
            <Divider />
            <Checkbox
              checked={ownershipAcknowledgement}
              onChange={(event) => setOwnershipAcknowledgement(event.currentTarget.checked)}
              label="By submitting an entry you consent that in the event that you win the bounty, the creator of the bounty has ownership over your entry, and can do with it what they will."
            />
          </>
        )}
        <Group mt="xl" justify="flex-end">
          <NavigateBack url={`/bounties/${bounty.id}`}>
            {({ onClick }) => (
              <Button variant="light" color="gray" onClick={onClick}>
                Discard Changes
              </Button>
            )}
          </NavigateBack>

          <Button
            loading={bountyEntryUpsertMutation.isPending && !creating}
            disabled={
              bountyEntryUpsertMutation.isPending ||
              (!bountyEntry && !ownershipAcknowledgement) ||
              !features.canWrite
            }
            onClick={() => setCreating(false)}
            type="submit"
          >
            Save
          </Button>
        </Group>
      </Stack>
    </Form>
  );
}

type Props = { bountyEntry?: BountyEntryGetById; bounty: BountyGetById };
