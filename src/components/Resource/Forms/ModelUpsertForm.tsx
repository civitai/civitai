import { COM_FACE_REFUSED_MESSAGE } from '~/shared/utils/model-sfw-face';
import type { ChipProps } from '@mantine/core';
import {
  Alert,
  Anchor,
  Button,
  Checkbox,
  Chip,
  Divider,
  getPrimaryShade,
  Group,
  Input,
  Modal,
  Paper,
  Radio,
  Stack,
  Text,
  ThemeIcon,
  useComputedColorScheme,
  useMantineTheme,
} from '@mantine/core';
import { IconClockCheck, IconExclamationMark, IconGlobe } from '@tabler/icons-react';
import clsx from 'clsx';
import { useRouter } from 'next/router';
import React, { useEffect, useMemo, useRef } from 'react';
import * as z from 'zod';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { ContainerGrid2 } from '~/components/ContainerGrid/ContainerGrid';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { InfoPopover } from '~/components/InfoPopover/InfoPopover';
import { SubscriptionRequiredBlock } from '~/components/Subscriptions/SubscriptionRequiredBlock';
import { useCreatorProgramRequirements } from '~/components/Buzz/CreatorProgramV2/CreatorProgram.util';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import {
  inheritedMetricPrivacy,
  metricPrivacyAccessFor,
} from '~/components/Resource/Forms/metric-privacy-hints';
import { MetricPrivacyControls } from '~/components/Resource/Forms/MetricPrivacyControls';
import { getMetricVisibilityChoices } from '~/server/utils/model-metric-privacy';
import { Form } from '~/libs/form/components/Form';
import { InputCheckbox } from '~/libs/form/inputs/InputCheckbox';
import { InputChipGroup } from '~/libs/form/inputs/InputChipGroup';
import { InputMultiSelect } from '~/libs/form/inputs/InputMultiSelect';
import { InputRadioGroup } from '~/libs/form/inputs/InputRadioGroup';
import { InputRTE } from '~/libs/form/inputs/InputRTE';
import { InputSegmentedControl } from '~/libs/form/inputs/InputSegmentedControl';
import { InputSelect } from '~/libs/form/inputs/InputSelect';
import { InputTags } from '~/libs/form/inputs/InputTags';
import { InputText } from '~/libs/form/inputs/InputText';
import { useForm } from '~/libs/form/hooks/useForm';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { TagSort } from '~/server/common/enums';
import type { ModelMeta, ModelUpsertInput } from '~/server/schema/model.schema';
import { modelUpsertSchema } from '~/server/schema/model.schema';
import {
  isModelNameTooLong,
  MODEL_NAME_MAX_LENGTH,
  MODEL_NAME_TOO_LONG_MESSAGE,
} from '~/shared/constants/model-name.constants';
import { getSanitizedStringSchema } from '~/server/schema/utils.schema';
import type { ModelType } from '~/shared/utils/prisma/enums';
import {
  Availability,
  CheckpointType,
  CommercialUse,
  ModelStatus,
  ModelUploadType,
  TagTarget,
} from '~/shared/utils/prisma/enums';
import {
  getModelTypeSelectData,
  resolveModelTypeDefaults,
} from '~/shared/constants/model-type.constants';
import type { ModelById } from '~/types/router';
import { showErrorNotification } from '~/utils/notifications';
import { parseNumericString } from '~/utils/query-string-helpers';
import { getDisplayName, getModelUrl, splitUppercase, titleCase } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';
import { isDefined } from '~/utils/type-guards';
import styles from './ModelUpsertForm.module.scss';
import { InputCollectionSelect } from '~/libs/form/components/CollectionSelectInput';
import {
  ModelListingTabs,
  confirmSameCardOnBothSites,
} from '~/components/Resource/Forms/ModelListingTabs';
import { RequestLockReviewLink } from '~/components/Model/LockReview/RequestLockReview';
import { NsfwLockSource } from '~/components/Model/LockReview/ComFaceDisputeAlert';
import { matureLockReasonSentence } from '~/shared/constants/mature-lock-reason.constants';
import { requestableLocks } from '@civitai/shared/lock-review';

const schema = modelUpsertSchema
  .extend({
    category: z.coerce.number().gt(0, 'Required'),
    // `allowBlurbs` must mirror `modelUpsertSchema`'s own description field. This override exists
    // only to add the empty check, but re-declaring the field also re-declares the sanitize — and
    // without the flag this strips `data-type`/`data-id` off a blurb CLIENT-SIDE, before the
    // request is sent. The server schema never sees the reference, no BlurbReference row is
    // written, and the words are left frozen as ordinary text: the control renders, the chip
    // inserts, and the feature silently does nothing on this surface alone.
    description: getSanitizedStringSchema({ allowBlurbs: true, allowTables: true }).refine(
      (data) => {
        return data && data.length > 0 && data !== '<p></p>';
      },
      'Cannot be empty'
    ),
    poi: z.string().refine((data) => !!data.length, 'Required'),
    attestation: z.boolean().refine((data) => !!data, 'Required'),
  })
  .refine((data) => (data.type === 'Checkpoint' ? !!data.checkpointType : true), {
    error: 'Please select the checkpoint type',
    path: ['checkpointType'],
  })
  .refine((data) => !(data.nsfw && data.poi === 'true'), {
    error: 'Mature content depicting actual people is not permitted.',
  })
  .refine((data) => !(data.nsfw && data.sfwOnly), {
    error:
      'This resource is intended to produce mature themes and cannot be used for NSFW generation',
  })
  .refine((data) => !(data.nsfw && data.minor), {
    error:
      'Minor resources cannot be used for NSFW generation. Please revise the content of this listing.',
  })
  .refine((data) => !(data.availability === Availability.Private && !data.sfwOnly), {
    error: 'Private models must be set to SFW only.',
    path: ['sfwOnly'],
  });

type ModelUpsertSchema = z.infer<typeof schema>;

const querySchema = z.object({
  category: z.preprocess(parseNumericString, z.coerce.number().optional()),
  templateId: z.coerce.number().optional(),
  bountyId: z.coerce.number().optional(),
});

const commercialUseOptions: Array<{ value: CommercialUse; label: string }> = [
  { value: CommercialUse.Image, label: 'Sell generated images' },
  { value: CommercialUse.RentCivit, label: 'Use on Civitai generation service' },
  { value: CommercialUse.Rent, label: 'Use on other generation services' },
  { value: CommercialUse.Sell, label: 'Sell this model' },
  { value: CommercialUse.SellMerge, label: 'Sell merges using this model' },
];

// 'tags' is deliberately absent: the field is named `tagsOnModels`, so the watch effect below
// could never auto-apply it, the input has no locked state, and nothing enforces it server-side.
const lockableProperties = ['nsfw', 'poi', 'minor', 'sfwOnly', 'category'];
// In the form's own shapes: `poi` is held as a radio string.
const restrictiveValues: Record<string, unknown> = {
  nsfw: true,
  poi: 'true',
  minor: true,
  sfwOnly: true,
};
// What the server's flag actions lock (MINOR_LOCKED_PROPERTIES, POI_LOCKED_PROPERTIES,
// SFW_ONLY_LOCKED_PROPERTIES): with one of these flags on, nsfw=false is the restrictive value.
const flagLockSets: Record<string, string[]> = {
  minor: ['minor', 'nsfw', 'sfwOnly'],
  poi: ['poi', 'nsfw', 'sfwOnly'],
  sfwOnly: ['nsfw', 'sfwOnly'],
};

const availabilityDetails = {
  [Availability.Public]: {
    label: 'Publish publicly',
    description:
      'Civitai users will see your model. You can make it available for Download and/or Generation.',
    icon: <IconGlobe size={24} />,
  },
  [Availability.Private]: {
    label: 'Keep it private',
    description:
      'Only you will see your model. You may use it for Private Generation and Publish it at any time.',
    icon: <IconClockCheck size={24} />,
  },
};

export function ModelUpsertForm({ id, model, children, onSubmit, modelVersionId }: Props) {
  const router = useRouter();
  const result = querySchema.safeParse(router.query);
  const currentUser = useCurrentUser();
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');

  const defaultCategory = result.success ? result.data.category ?? 0 : 0;
  // One snapshot feeds both: `initialType` reaches the form once through defaultValues, so a
  // `grandfatheredType` that kept recomputing could drift from it if a caller ever mounted this
  // form before `model` arrived.
  const initialModel = useRef(model).current;
  const { grandfatheredType, initialType, replacedType } = resolveModelTypeDefaults(initialModel);
  const initialMeta = model?.meta as ModelMeta | null | undefined;
  const defaultValues: ModelUpsertSchema = {
    ...model,
    name: model?.name ?? '',
    description: model?.description ?? '',
    sfwName: model?.sfwName ?? null,
    sfwDescription: model?.sfwDescription ?? null,
    coverImageId: model?.coverImageId ?? null,
    sfwCoverImageId: model?.sfwCoverImageId ?? null,
    tagsOnModels: model?.tagsOnModels?.filter((tag) => !tag.isCategory) ?? [],
    status: model?.status ?? 'Draft',
    type: initialType,
    checkpointType: model?.checkpointType,
    uploadType: model?.uploadType ?? 'Created',
    poi: model?.poi == null ? '' : model?.poi ? 'true' : 'false',
    nsfw: model?.nsfw ?? false,
    allowCommercialUse: model?.allowCommercialUse ?? [
      CommercialUse.Image,
      CommercialUse.RentCivit,
      CommercialUse.Rent,
      CommercialUse.Sell,
      CommercialUse.SellMerge,
    ],
    allowDerivatives: model?.allowDerivatives ?? true,
    allowNoCredit: model?.allowNoCredit ?? true,
    allowDifferentLicense: model?.allowDifferentLicense ?? true,
    category: model?.tagsOnModels?.find((tag) => !!tag.isCategory)?.id ?? defaultCategory,
    attestation: !!model?.id,
    availability: model?.availability ?? Availability.Public,
    // A model whose `meta` is null predates the metric-privacy feature. Left null, RHF's `get`
    // returns null (not the default) for every `meta.*` path, so the choices are always seeded.
    meta: {
      ...(initialMeta ?? {}),
      // The form holds the schema INPUT (choices, including inherit); defaultValues is typed as its output.
      metricVisibility: getMetricVisibilityChoices(
        initialMeta
      ) as unknown as ModelMeta['metricVisibility'],
    },
  };

  const form = useForm({ schema, mode: 'onChange', defaultValues, shouldUnregister: false });
  const queryUtils = trpc.useUtils();

  const [type, allowDerivatives] = form.watch(['type', 'allowDerivatives']);
  const [nsfw, poi, sfwOnly, minor] = form.watch(['nsfw', 'poi', 'sfwOnly', 'minor']);
  const watchedTags = form.watch('tagsOnModels') ?? [];
  const allowCommercialUse = form.watch('allowCommercialUse') as CommercialUse[] | undefined;
  const availability = form.watch('availability');
  const nameLength = (form.watch('name') ?? '').length;
  const isPrivate = availability === Availability.Private;
  const hasPoiInNsfw = nsfw && poi === 'true';
  const hasSfwOnlyNsfw = nsfw && sfwOnly;
  const { isDirty, errors } = form.formState;
  const features = useFeatureFlags();
  const { requirements } = useCreatorProgramRequirements();
  const isActiveCreatorMember = !!requirements?.validMembership;
  const userSettings = useCurrentUserSettings();
  const inheritedMetrics = inheritedMetricPrivacy({
    level: 'model',
    userSettings,
    isOwner: !model?.user || model.user.id === currentUser?.id,
    ownerDefaults: model?.ownerMetricPrivacyDefaults,
  });

  const chipProps: Partial<ChipProps> = {
    size: 'sm',
    radius: 'sm',
    width: '100%',
    variant: 'filled',
    className: clsx(styles.availabilityChip, 'my-2'),
    classNames: { iconWrapper: 'hidden' },
  };

  const { data, isLoading: loadingCategories } = trpc.tag.getAll.useQuery({
    categories: true,
    entityType: ['Model'],
    unlisted: false,
    sort: TagSort.MostModels,
    limit: 100,
  });
  const isModerator = !!currentUser?.isModerator;
  const { data: blockedTagsData } = trpc.system.getCreationBlockedTags.useQuery(undefined, {
    enabled: !isModerator,
  });
  const blockedTagIds = useMemo(
    () => (isModerator ? new Set<number>() : new Set((blockedTagsData ?? []).map((t) => t.id))),
    [blockedTagsData, isModerator]
  );
  const blockedTagNames = useMemo(
    () => (isModerator ? new Set<string>() : new Set((blockedTagsData ?? []).map((t) => t.name))),
    [blockedTagsData, isModerator]
  );
  const isBlockedTag = (tag: { id?: number; name?: string | null }) => {
    if (isModerator) return false;
    if (tag.id && blockedTagIds.has(tag.id)) return true;
    const name = tag.name?.toLowerCase().trim();
    return !!name && blockedTagNames.has(name);
  };
  const blockedTagsOnModel = useMemo(
    () => (Array.isArray(watchedTags) ? watchedTags.filter((t) => isBlockedTag(t)) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [watchedTags, blockedTagIds, blockedTagNames, isModerator]
  );
  const categories =
    data?.items
      .filter((tag) => !blockedTagIds.has(tag.id))
      .map((tag) => ({ label: titleCase(tag.name), value: tag.id })) ?? [];

  const handleModelTypeChange = (value: ModelType) => {
    form.setValue('checkpointType', null);
    switch (value) {
      case 'Checkpoint':
        form.setValue('checkpointType', CheckpointType.Merge);
        break;
      default:
        break;
    }
  };

  const upsertModelMutation = trpc.model.upsert.useMutation({
    onSuccess: async (data, payload) => {
      await queryUtils.model.getById.invalidate({ id: data.id });
      await queryUtils.model.getAllInfiniteSimple.invalidate();
      if (!payload.id) await queryUtils.model.getMyDraftModels.invalidate();
      onSubmit(data);
    },
    onError: (error, payload) => {
      showErrorNotification({ error: new Error(error.message), title: 'Failed to save model' });
      // A refused civitai.com version can lock the rating, which brings up the Dispute button.
      if (typeof payload.id === 'number' && error.message === COM_FACE_REFUSED_MESSAGE)
        void queryUtils.report.getLockReviewState.invalidate({ id: payload.id });
    },
  });

  const handleSubmit = ({
    category,
    tagsOnModels = [],
    poi,
    attestation,
    ...rest
  }: z.infer<typeof schema>) => {
    if (!attestation)
      return form.setError(
        'attestation',
        { message: 'Required', type: 'required' },
        { shouldFocus: true }
      );

    if (isModelNameTooLong(rest.name, model?.id ? model.name : undefined))
      return form.setError(
        'name',
        { message: MODEL_NAME_TOO_LONG_MESSAGE, type: 'maxLength' },
        { shouldFocus: true }
      );

    const offending = (tagsOnModels ?? []).filter((tag) => isBlockedTag(tag));
    if (offending.length) {
      const names = offending.map((t) => t.name).join(', ');
      form.setError(
        'tagsOnModels',
        {
          message: `Remove these tags before saving: ${names}`,
          type: 'manual',
        },
        { shouldFocus: true }
      );
      showErrorNotification({
        title: 'Blocked tags present',
        error: new Error(`Remove these tags before saving: ${names}`),
      });
      return;
    }

    const bountyId = result.success ? result.data.bountyId : undefined;
    if (isDirty || bountyId) {
      // A template seeds the first save only: the server reads id + templateId as "create another model".
      const templateId = rest.id ? undefined : result.success ? result.data.templateId : undefined;
      const selectedCategory = data?.items.find((cat) => cat.id === category);
      const tags =
        tagsOnModels && selectedCategory ? tagsOnModels.concat([selectedCategory]) : tagsOnModels;
      const save = (
        comFace?: Pick<typeof rest, 'sfwName' | 'sfwDescription' | 'sfwCoverImageId'>
      ) =>
        upsertModelMutation.mutate({
          ...rest,
          ...comFace,
          tagsOnModels: tags,
          templateId,
          bountyId,
          // manually transform poi
          poi: poi === 'true',
        });
      if (rest.sfwName != null && !rest.sfwName.trim())
        return confirmSameCardOnBothSites(() =>
          save({ sfwName: null, sfwDescription: null, sfwCoverImageId: null })
        );
      save();
    } else onSubmit(defaultValues);
  };

  // The box is hidden while merges are off; clear it so re-allowing merges does not bring back a
  // stale tick the creator cannot see.
  useEffect(() => {
    if (!allowDerivatives) form.setValue('allowDifferentLicense', false);
  }, [allowDerivatives]); // eslint-disable-line react-hooks/exhaustive-deps

  // Set while one control's onChange writes another field, so the lock watcher can tell that write
  // from the moderator using the field itself. RHF's watch `type` cannot: once any field has had a
  // change event, `type: 'change'` stays in its form state and rides on every later setValue.
  const settingDerivedValue = useRef(false);
  // The creator's own sfwOnly choice, kept apart from the form value that derived writes overwrite.
  const ownSfwOnly = useRef(defaultValues.sfwOnly ?? false);
  const setDerivedValue: typeof form.setValue = (...args) => {
    settingDerivedValue.current = true;
    try {
      form.setValue(...args);
    } finally {
      settingDerivedValue.current = false;
    }
  };
  const syncSfwOnly = (next: { minor?: boolean; poi?: string; availability?: Availability }) => {
    const values = { ...form.getValues(), ...next };
    if (values.minor || values.poi === 'true' || values.availability === Availability.Private)
      setDerivedValue('sfwOnly', true);
    else if (!isLocked('sfwOnly')) setDerivedValue('sfwOnly', !values.nsfw && ownSfwOnly.current);
  };

  useEffect(() => {
    // Locks this form took on its own; released again once nothing calls for them.
    const autoLocked = new Set<string>();
    const touched = new Set<string>();
    // Never auto-locked again until the moderator adds them back.
    const removedByModerator = new Set<string>();
    let lastLocks = (defaultValues.lockedProperties ?? []).filter(isDefined);
    let writingLocks = false;
    const subscription = form.watch((value, { name }) => {
      if (!currentUser?.isModerator || !name) return;
      const stored = (value.lockedProperties ?? []).filter(isDefined);
      if (name === 'lockedProperties') {
        if (!writingLocks) {
          for (const field of lastLocks)
            if (!stored.includes(field)) {
              removedByModerator.add(field);
              autoLocked.delete(field);
            }
          for (const field of stored) removedByModerator.delete(field);
        }
        lastLocks = stored;
        return;
      }
      if (!lockableProperties.includes(name)) return;

      const valueOf = (field: string) => value[field as keyof typeof value];
      // Restrictive, and either moved there in this edit or set there by the moderator's own hand.
      const isOn = (field: string) =>
        valueOf(field) === restrictiveValues[field] &&
        (touched.has(field) ||
          valueOf(field) !== defaultValues[field as keyof typeof defaultValues]);
      const flagsOn = Object.keys(flagLockSets).filter(isOn);
      const calledFor = (field: string) =>
        !removedByModerator.has(field) &&
        (isOn(field) || flagsOn.some((flag) => flagLockSets[flag].includes(field)));

      const locked = new Set(stored);
      if (!settingDerivedValue.current) {
        touched.add(name);
        autoLocked.delete(name);
        removedByModerator.delete(name);
        locked.add(name);
      }
      for (const field of lockableProperties) {
        if (calledFor(field) && !locked.has(field)) {
          autoLocked.add(field);
          locked.add(field);
        } else if (!calledFor(field) && autoLocked.delete(field)) {
          locked.delete(field);
        }
      }
      if (locked.size !== stored.length || stored.some((field) => !locked.has(field))) {
        writingLocks = true;
        try {
          form.setValue('lockedProperties', [...locked]);
        } finally {
          writingLocks = false;
        }
      }
    });
    return () => {
      subscription.unsubscribe();
    };
  }, []); // eslint-disable-line

  const modelUser = model?.user?.username ?? currentUser?.username;

  function isLocked(key: string) {
    return !currentUser?.isModerator ? model?.lockedProperties?.includes(key) : false;
  }

  function isLockedDescription(key: string, defaultDescription?: string) {
    if (!model?.lockedProperties?.includes(key)) return defaultDescription;
    if (!model.id || !requestableLocks(model).some((lock) => lock === key))
      return 'Locked by moderator';
    const reason = key === 'nsfw' && model.matureLockReason;
    return (
      <>
        {reason ? (
          matureLockReasonSentence(reason)
        ) : key === 'nsfw' ? (
          <NsfwLockSource modelId={model.id} />
        ) : (
          'Locked by moderator'
        )}{' '}
        · <RequestLockReviewLink model={{ ...model, id: model.id }} />
      </>
    );
  }

  const isTrained = model?.uploadType === ModelUploadType.Trained;
  const isDraft = model?.status === ModelStatus.Draft;

  const nameInput = (
    <InputText
      name="name"
      label="Name"
      placeholder="Name"
      withAsterisk
      maxLength={model?.id ? undefined : MODEL_NAME_MAX_LENGTH}
      description={
        <Text component="span" size="xs" c={nameLength > MODEL_NAME_MAX_LENGTH ? 'red' : 'dimmed'}>
          {nameLength}/{MODEL_NAME_MAX_LENGTH}
        </Text>
      }
    />
  );
  const descriptionInput = (
    <InputRTE
      name="description"
      label="Description"
      description="Tell us what your model does"
      includeControls={[
        'markdown',
        'heading',
        'formatting',
        'list',
        'link',
        'media',
        'mentions',
        'colors',
        'blurb',
      ]}
      editorSize="xl"
      placeholder="What does your model do? What's it for? What is your model good at? What should it be used for? What is your resource bad at? How should it not be used?"
      withAsterisk
    />
  );

  return (
    <Form id={id} form={form} onSubmit={handleSubmit}>
      <ContainerGrid2 gutter="xl">
        <ContainerGrid2.Col span={12}>
          <Stack>
            {features.modelComFace ? (
              <ModelListingTabs
                modelId={model?.id}
                comFaceRemoved={model?.comFaceRemoved}
                comCoverState={model?.comCoverState}
                redFields={
                  <>
                    {nameInput}
                    {descriptionInput}
                  </>
                }
              />
            ) : (
              nameInput
            )}
            <Stack gap={5}>
              {replacedType && (
                <AlertWithIcon
                  color="yellow"
                  iconColor="yellow"
                  icon={<IconExclamationMark />}
                  size="sm"
                >
                  {`This template is ${getDisplayName(
                    replacedType
                  )}, which new models can no longer be. The type has been set to Other. Pick the one that fits before you publish.`}
                </AlertWithIcon>
              )}
              <Group gap="sm" grow>
                <InputSelect
                  name="type"
                  label="Type"
                  placeholder="Type"
                  data={getModelTypeSelectData(grandfatheredType)}
                  onChange={handleModelTypeChange}
                  disabled={isTrained}
                  allowDeselect={false}
                  withAsterisk
                />
                {type === 'Checkpoint' && (
                  <Input.Wrapper label="Checkpoint Type" withAsterisk>
                    <InputSegmentedControl
                      name="checkpointType"
                      data={Object.values(CheckpointType).map((type) => ({
                        label: splitUppercase(type),
                        value: type,
                      }))}
                      color="blue"
                      styles={{
                        root: {
                          border: `1px solid ${
                            errors.checkpointType
                              ? theme.colors.red[getPrimaryShade(theme, colorScheme)]
                              : colorScheme === 'dark'
                              ? theme.colors.dark[4]
                              : theme.colors.gray[4]
                          }`,
                          background: 'none',
                          height: 36,
                        },
                        label: {
                          padding: '2px 10px',
                        },
                      }}
                      fullWidth
                    />
                  </Input.Wrapper>
                )}
              </Group>
              {errors.checkpointType && <Input.Error>{errors.checkpointType.message}</Input.Error>}
            </Stack>
            <InputSelect
              name="category"
              label="Category"
              disabled={isLocked('category')}
              description={isLockedDescription(
                'category',
                `Selecting the closest match helps users find your resource.`
              )}
              withAsterisk
              placeholder="Select a Category"
              nothingFoundMessage="Nothing found"
              data={categories}
              loading={loadingCategories}
              searchable
            />
            <InputTags
              name="tagsOnModels"
              label={
                <Group gap={4} wrap="nowrap">
                  <Input.Label>Tags</Input.Label>
                  <InfoPopover type="hover" size="xs" iconProps={{ size: 14 }}>
                    <Text>
                      Tags are how users filter content on the site. It&apos;s important to
                      correctly tag your content so it can be found by interested users
                    </Text>
                  </InfoPopover>
                </Group>
              }
              description="Search or create tags for your model"
              target={[TagTarget.Model]}
              filter={(tag) => {
                if (tag.name && isBlockedTag({ name: tag.name })) return false;
                return data && tag.name
                  ? !data.items.map((cat) => cat.name).includes(tag.name)
                  : true;
              }}
            />
            {blockedTagsOnModel.length > 0 && (
              <AlertWithIcon color="yellow" iconColor="yellow" icon={<IconExclamationMark />}>
                <Text size="sm">
                  The following tags can no longer be applied to models and must be removed before
                  saving:{' '}
                  <Text component="span" fw={600}>
                    {blockedTagsOnModel.map((t) => t.name).join(', ')}
                  </Text>
                  .
                </Text>
              </AlertWithIcon>
            )}
            {!features.modelComFace && descriptionInput}
            {modelUser && (
              <InputCollectionSelect
                name="meta.showcaseCollectionId"
                label="Showcase Collection"
                description="Select the collection this model belongs to"
                username={modelUser}
              />
            )}
            <Paper radius="md" p="md" withBorder>
              <Stack gap="xs">
                <Text size="sm" fw={600}>
                  Creator Controls: metric privacy
                </Text>
                <MetricPrivacyControls
                  level="model"
                  inherited={inheritedMetrics}
                  access={metricPrivacyAccessFor({
                    isOwner: !model?.user || model.user.id === currentUser?.id,
                    ownerHasMembership: isActiveCreatorMember,
                  })}
                />
              </Stack>
            </Paper>
          </Stack>
        </ContainerGrid2.Col>
        <ContainerGrid2.Col span={12}>
          <Stack>
            <Paper radius="md" p="xl" withBorder>
              <ContainerGrid2 gutter="xs">
                <ContainerGrid2.Col span={{ base: 12, xs: 6 }}>
                  <Stack gap="xs">
                    <Text size="md" fw={500} style={{ lineHeight: 1.2 }} mb="xs">
                      {`When using this model, I give permission for users to:`}
                    </Text>
                    <InputCheckbox name="allowNoCredit" label="Use without crediting me" />
                    <InputCheckbox name="allowDerivatives" label="Share merges of this model" />
                    {allowDerivatives && (
                      <InputCheckbox
                        name="allowDifferentLicense"
                        label="Use different permissions on merges"
                      />
                    )}
                    <Text size="xs" c="dimmed">
                      Learn more about how licensing works by reading our{' '}
                      <Anchor
                        href="https://education.civitai.com/guide-to-licensing-options-on-civitai/ "
                        target="_blank"
                        rel="nofollow noreferrer"
                        inherit
                      >
                        Licensing Guide
                      </Anchor>
                      .
                    </Text>
                  </Stack>
                </ContainerGrid2.Col>
                <ContainerGrid2.Col span={{ base: 12, xs: 6 }}>
                  <Stack gap="xs">
                    <Stack gap={4}>
                      <Group gap={4} wrap="nowrap">
                        <Text size="md" fw={500} style={{ lineHeight: 1.2 }}>
                          Commercial Use
                        </Text>
                        <InfoPopover size="xs" iconProps={{ size: 14 }}>
                          <Text>
                            These permissions determine what others can do with your resource.
                            Select the options that make the most sense for your use case.
                          </Text>
                        </InfoPopover>
                      </Group>
                      <Text size="xs" c="dimmed" style={{ lineHeight: 1.2 }}>
                        Select all permissions you would like to apply to your model.
                      </Text>
                    </Stack>
                    <Checkbox.Group
                      value={allowCommercialUse}
                      defaultValue={defaultValues.allowCommercialUse}
                      onChange={(v) => {
                        if (v.includes(CommercialUse.Sell)) {
                          const deduped = new Set([
                            ...(v as CommercialUse[]),
                            CommercialUse.RentCivit,
                            CommercialUse.Rent,
                          ]);
                          form.setValue('allowCommercialUse', Array.from(deduped), {
                            shouldDirty: true,
                          });
                        } else if (v.includes(CommercialUse.Rent)) {
                          const deduped = new Set([
                            ...(v as CommercialUse[]),
                            CommercialUse.RentCivit,
                          ]);
                          form.setValue('allowCommercialUse', Array.from(deduped), {
                            shouldDirty: true,
                          });
                        } else {
                          form.setValue('allowCommercialUse', v as CommercialUse[], {
                            shouldDirty: true,
                          });
                        }
                      }}
                    >
                      <Group gap="xs">
                        {commercialUseOptions.map(({ value, label }) => (
                          <Checkbox
                            key={value}
                            value={value}
                            label={label}
                            disabled={
                              (value === CommercialUse.RentCivit &&
                                (allowCommercialUse?.includes(CommercialUse.Sell) ||
                                  allowCommercialUse?.includes(CommercialUse.Rent))) ||
                              (value === CommercialUse.Rent &&
                                allowCommercialUse?.includes(CommercialUse.Sell))
                            }
                          />
                        ))}
                      </Group>
                    </Checkbox.Group>
                  </Stack>
                </ContainerGrid2.Col>
              </ContainerGrid2>
            </Paper>
            <Paper radius="md" p="xl" withBorder>
              <Stack gap="xs">
                <Text size="md" fw={500}>
                  This resource:
                </Text>
                <InputRadioGroup
                  name="poi"
                  label="Depicts an actual person"
                  description={isLockedDescription(
                    'poi',
                    'This model was trained on real imagery of a living, or deceased, person, or depicts a character portrayed by a real-life actor or actress. E.g. Tom Cruise or Tom Cruise as Maverick.'
                  )}
                  onChange={(value) => {
                    setDerivedValue('nsfw', value === 'true' ? false : undefined);
                    syncSfwOnly({ poi: value });
                  }}
                >
                  <Group mt="xs">
                    <Radio value="true" label="Yes" disabled={isLocked('poi')} />
                    <Radio value="false" label="No" disabled={isLocked('poi')} />
                  </Group>
                </InputRadioGroup>
                {/* TODO more clarification here. disable? */}
                {poi === 'true' && (
                  <AlertWithIcon color="red" pl={10} iconColor="red" icon={<IconExclamationMark />}>
                    <Text>
                      The upload of models and images intended to depict a real person is
                      prohibited.
                    </Text>
                  </AlertWithIcon>
                )}
                <InputCheckbox
                  name="nsfw"
                  label="Is intended to produce mature themes"
                  disabled={isLocked('nsfw') || poi === 'true' || minor || isPrivate}
                  description={isLockedDescription('nsfw')}
                  onChange={(event) => {
                    if (event.target.checked) {
                      setDerivedValue('poi', 'false');
                      setDerivedValue('sfwOnly', false);
                    }
                  }}
                  className="mt-2"
                />
                <InputCheckbox
                  name="minor"
                  label="Intended to depict a minor character"
                  disabled={isLocked('minor') || nsfw}
                  description={isLockedDescription('minor')}
                  onChange={(event) => {
                    if (event.target.checked) setDerivedValue('nsfw', false);
                    syncSfwOnly({ minor: event.target.checked });
                  }}
                />
                <InputCheckbox
                  name="sfwOnly"
                  label="Cannot be used for NSFW generation"
                  disabled={isLocked('sfwOnly') || nsfw || minor || poi === 'true' || isPrivate}
                  description={isLockedDescription(
                    'sfwOnly',
                    "Also limits this model's public showcase and search preview to PG and PG-13 images."
                  )}
                  onChange={(event) => {
                    ownSfwOnly.current = event.target.checked;
                  }}
                />
              </Stack>
            </Paper>
            {currentUser?.isModerator && (
              <Paper radius="md" p="xl" withBorder>
                <InputMultiSelect
                  name="lockedProperties"
                  label="Locked properties"
                  data={lockableProperties}
                />
              </Paper>
            )}
            {hasPoiInNsfw && (
              <>
                <Alert color="red" pl={10}>
                  <Group wrap="nowrap" gap={10}>
                    <ThemeIcon color="red">
                      <IconExclamationMark />
                    </ThemeIcon>
                    <Text size="xs" style={{ lineHeight: 1.2 }}>
                      Mature content depicting actual people is not permitted.
                    </Text>
                  </Group>
                </Alert>
                <Text size="xs" c="dimmed" style={{ lineHeight: 1.2 }}>
                  Please revise the content of this listing to ensure no actual person is depicted
                  in an mature context out of respect for the individual.
                </Text>
              </>
            )}
            {hasSfwOnlyNsfw && (
              <>
                <Alert color="red" pl={10}>
                  <Group wrap="nowrap" gap={10}>
                    <ThemeIcon color="red">
                      <IconExclamationMark />
                    </ThemeIcon>
                    <Text size="xs" style={{ lineHeight: 1.2 }}>
                      This resource is intended to produce mature themes and cannot be used for NSFW
                      generation. These options are mutually exclusive.
                    </Text>
                  </Group>
                </Alert>
                <Text size="xs" c="dimmed" style={{ lineHeight: 1.2 }}>
                  Please revise the content of this listing.
                </Text>
              </>
            )}
            {!model?.id && (
              <InputCheckbox
                name="attestation"
                label="I acknowledge that I have reviewed the choices above, selected the appropriate option, and understand that my account may be at risk if the selection is found to be incorrect."
              />
            )}

            {isTrained && isDraft && features.privateModels && (
              <InputChipGroup
                name="availability"
                onChange={async (v) => {
                  const selected = Array.isArray(v) ? v[0] : v;
                  if (!selected) return;

                  const value = selected as Availability;
                  const isPrivate = value === Availability.Private;
                  syncSfwOnly({ availability: value });

                  if (isPrivate) {
                    // Open automatic configurator modal:
                    // event.preventDefault();
                    // event.stopPropagation();

                    const { attestation } = form.getValues();

                    if (!attestation)
                      return form.setError(
                        'attestation',
                        { message: 'Required', type: 'required' },
                        { shouldFocus: true }
                      );

                    if (
                      isModelNameTooLong(form.getValues('name'), model?.id ? model.name : undefined)
                    )
                      return form.setError(
                        'name',
                        { message: MODEL_NAME_TOO_LONG_MESSAGE, type: 'maxLength' },
                        { shouldFocus: true }
                      );

                    const isValid = await form.trigger();
                    if (!isValid) {
                      const errorKeys: string[] = Object.keys(form.formState.errors ?? {});
                      if (errorKeys.length > 0) {
                        // @ts-ignore eslint-disable-next-line
                        form.setFocus(form.formState.errors[errorKeys[0]].ref.name, {
                          shouldSelect: true,
                        });
                      }

                      showErrorNotification({
                        title: 'Please fill out all required fields',
                        error: new Error(
                          'Looks like you are missing some information about this model before you can make it private'
                        ),
                      });
                      return;
                    }

                    // Nothing is stored until the dialog completes, so a refused or dismissed one
                    // puts the chip back on what the model actually is.
                    const restoreAvailability = () => {
                      const availability = model?.availability ?? Availability.Public;
                      form.setValue('availability', availability);
                      syncSfwOnly({ availability });
                    };
                    const parsed = schema.safeParse(form.getValues());
                    if (!parsed.success) {
                      restoreAvailability();
                      showErrorNotification({
                        title: 'This model cannot be made private',
                        error: new Error(
                          parsed.error.issues[0]?.message ?? 'Invalid model settings'
                        ),
                      });
                      return;
                    }

                    dialogStore.trigger({
                      component: PrivateModelAutomaticSetup,
                      props: { ...parsed.data, modelVersionId, onCancel: restoreAvailability },
                    });

                    return;
                  }
                }}
              >
                <Group grow gap="sm">
                  {Object.keys(availabilityDetails).map((type) => {
                    const details = availabilityDetails[type as keyof typeof availabilityDetails];
                    const Wrap = ({ children }: { children: React.ReactNode }) =>
                      type === 'Private' ? (
                        <SubscriptionRequiredBlock feature="private-models">
                          {children}
                        </SubscriptionRequiredBlock>
                      ) : (
                        <>{children}</>
                      );

                    return (
                      <Wrap key={type}>
                        <Chip value={type} {...chipProps}>
                          <Stack gap={4} align="center" w="100%" px="sm">
                            {details.icon}
                            <Text fw="bold">{details.label}</Text>
                            <Text className="text-wrap text-center">{details.description}</Text>
                          </Stack>
                        </Chip>
                      </Wrap>
                    );
                  })}
                </Group>
              </InputChipGroup>
            )}
          </Stack>
        </ContainerGrid2.Col>
      </ContainerGrid2>
      {typeof children === 'function'
        ? children({ loading: upsertModelMutation.isPending })
        : children}
    </Form>
  );
}

type Props = {
  id?: string;
  onSubmit: (data: { id?: number }) => void;
  children: React.ReactNode | ((data: { loading: boolean }) => React.ReactNode);
  model?: Partial<Omit<ModelById, 'tagsOnModels'> & ModelUpsertInput>;
  modelVersionId?: number;
};

export const PrivateModelAutomaticSetup = ({
  modelVersionId,
  onCancel,
  ...form
}: ModelUpsertSchema & { modelVersionId?: number; onCancel?: () => void }) => {
  const dialog = useDialogContext();
  const utils = trpc.useUtils();
  const handleClose = dialog.onClose;
  const handleDismiss = () => {
    onCancel?.();
    handleClose();
  };
  const router = useRouter();
  const privateModelFromTrainingMutation = trpc.model.privateModelFromTraining.useMutation();

  const handleConfirm = async () => {
    try {
      await privateModelFromTrainingMutation.mutateAsync({
        ...form,
        poi: form.poi === 'true',
        id: form.id as number,
        availability: Availability.Private,
        sfwOnly: true,
        modelVersionIds: modelVersionId ? [modelVersionId] : undefined,
      });

      if (modelVersionId) {
        utils.model.getById.invalidate({ id: form.id });
        utils.modelVersion.getById.invalidate({ id: modelVersionId });
        utils.modelVersion.getByIdForEdit.invalidate({ id: modelVersionId });
      }

      if (form.id) {
        await router.replace(
          getModelUrl({ modelId: form.id, modelName: form.name, modelVersionId })
        );
      }

      handleClose();
    } catch (error) {
      showErrorNotification({
        title: 'Failed to make model private',
        error: new Error((error as Error).message),
      });
    }
  };

  return (
    <Modal {...dialog} onClose={handleDismiss} size="lg" withCloseButton={false} radius="md">
      <Group justify="space-between" mb="md">
        <Text size="lg" fw="bold">
          You are about to create a private model
        </Text>
      </Group>
      <Divider mx="-lg" mb="md" />
      <Stack gap="md">
        <Text>
          Private models are only visible to you and are not publicly accessible. You can Publish a
          private model at any time. By continuing, the model setup wizard will complete, and you
          will be able to use your resource in the Generator
        </Text>
        <Text fw="bold">Only PG (or SFW) content can be generated with private models.</Text>
        <Group ml="auto">
          <Button
            onClick={handleDismiss}
            color="gray"
            disabled={privateModelFromTrainingMutation.isPending}
          >
            Cancel
          </Button>
          <Button
            onClick={() => {
              handleConfirm();
            }}
            disabled={privateModelFromTrainingMutation.isPending}
            loading={privateModelFromTrainingMutation.isPending}
          >
            Make Private
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
};
