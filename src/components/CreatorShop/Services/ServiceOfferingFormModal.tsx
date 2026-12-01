import { Button, Group, Input, Modal, SimpleGrid, Stack, Switch } from '@mantine/core';
import { useWatch } from 'react-hook-form';
import { useState } from 'react';
import type * as z from 'zod';
import { SellerAffirmationCheckbox } from '~/components/CreatorShop/Services/SellerAffirmation';
import {
  newServiceFormQuestion,
  ServiceRequestFormEditor,
} from '~/components/CreatorShop/Services/ServiceRequestFormEditor';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ServiceOffering } from '~/components/CreatorShop/Services/creator-service.util';
import { useMutateMyServices } from '~/components/CreatorShop/Services/creator-service.util';
import { Form } from '~/libs/form/components/Form';
import { InputCheckbox } from '~/libs/form/inputs/InputCheckbox';
import { InputNumber } from '~/libs/form/inputs/InputNumber';
import { InputSelect } from '~/libs/form/inputs/InputSelect';
import { InputSimpleImageUpload } from '~/libs/form/inputs/InputSimpleImageUpload';
import { InputSwitch } from '~/libs/form/inputs/InputSwitch';
import { InputText } from '~/libs/form/inputs/InputText';
import { InputTextArea } from '~/libs/form/inputs/InputTextArea';
import { useForm } from '~/libs/form/hooks/useForm';
import { upsertServiceOfferingSchema } from '~/server/schema/creator-service.schema';
import {
  SERVICE_DELIVERY_DAYS_MAX,
  SERVICE_DELIVERY_DAYS_MIN,
  SERVICE_DESCRIPTION_MAX,
  SERVICE_OPEN_DEALS_MAX,
  SERVICE_OPEN_DEALS_MIN,
  SERVICE_PREVIEW_KIND_LABELS,
  SERVICE_PRICE_MAX,
  SERVICE_PRICE_MIN,
  SERVICE_REVISIONS_MAX,
  SERVICE_OFFERING_DEFAULT_RATING,
  SERVICE_OFFERING_RATINGS,
  SERVICE_TITLE_MAX,
} from '~/shared/constants/creator-service.constants';
import { SERVICES_TERMS_VERSION } from '~/shared/constants/creator-service-terms.constants';
import { isMatureServiceLevel } from '~/shared/constants/creator-services.constants';
import { browsingLevelLabels } from '~/shared/constants/browsingLevel.constants';
import {
  ServiceLicensePreset,
  ServiceOfferingStatus,
  ServicePreviewKind,
} from '~/shared/utils/prisma/enums';
import {
  SERVICE_LICENSE_CUSTOM_TEXT_MAX,
  SERVICE_LICENSE_PRESET_LABELS,
  SERVICE_LICENSE_PRESET_TERMS,
  SERVICE_LICENSE_RESALE_LABEL,
  serviceLicenseHasResaleToggle,
} from '~/shared/constants/creator-service-license.constants';
import { serviceRequestFormSchema } from '~/shared/utils/service-request-form';

const formSchema = upsertServiceOfferingSchema.omit({
  id: true,
  publish: true,
  affirmedTermsVersion: true,
});
type FormValues = z.infer<typeof formSchema>;

const previewKindOptions = Object.values(ServicePreviewKind).map((value) => ({
  value,
  label: SERVICE_PREVIEW_KIND_LABELS[value],
}));

const licenseOptions = Object.values(ServiceLicensePreset).map((value) => ({
  value,
  label: SERVICE_LICENSE_PRESET_LABELS[value],
}));

const ratingOptions = SERVICE_OFFERING_RATINGS.map((rating) => ({
  value: rating,
  label: isMatureServiceLevel(rating)
    ? `${browsingLevelLabels[rating]} (shown on civitai.red only)`
    : browsingLevelLabels[rating],
}));

const COPY_SUFFIX = ' (copy)';

/**
 * `offering` edits it. `copyOf` starts a NEW offering from another one's wording and terms: not its
 * cover, rating or affirmation.
 */
export function ServiceOfferingFormModal({
  offering,
  copyOf,
}: {
  offering?: ServiceOffering;
  copyOf?: ServiceOffering;
}) {
  const dialog = useDialogContext();
  const reviewsNext = !!useOptionalFeatureFlags()?.creatorServicesNext;
  const { upsert } = useMutateMyServices();
  const source = offering ?? copyOf;
  // Outside the rollout the license is neither shown nor sent, and the server leaves it as it is.
  const licenseEditor = !!useOptionalFeatureFlags()?.creatorServicesNext;

  const form = useForm({
    schema: formSchema,
    defaultValues: {
      title: copyOf
        ? copyOf.title.slice(0, SERVICE_TITLE_MAX - COPY_SUFFIX.length) + COPY_SUFFIX
        : offering?.title ?? '',
      description: source?.description ?? '',
      price: source?.price ?? 1000,
      deliveryDays: source?.deliveryDays ?? 5,
      revisionsIncluded: source?.revisionsIncluded ?? 2,
      maxOpenDeals: source?.maxOpenDeals ?? 3,
      previewKind: source?.previewKind ?? ServicePreviewKind.Image,
      allowReviewWork: source?.allowReviewWork ?? false,
      declaredNsfwLevel:
        offering?.declaredNsfwLevel ?? offering?.maxNsfwLevel ?? SERVICE_OFFERING_DEFAULT_RATING,
      coverImage: offering?.coverImage
        ? {
            ...offering.coverImage,
            metadata: (offering.coverImage.metadata as MixedObject | null) ?? undefined,
          }
        : null,
      ...(licenseEditor
        ? {
            licensePreset: source?.licensePreset ?? null,
            licenseCustomText: source?.licenseCustomText ?? '',
            licenseAllowResale: source?.licenseAllowResale ?? false,
            requestForm: serviceRequestFormSchema.safeParse(source?.requestForm).data ?? null,
          }
        : {}),
    },
  });
  const licensePreset = useWatch({ control: form.control, name: 'licensePreset' });
  const requestForm = useWatch({ control: form.control, name: 'requestForm' });
  const [price, deliveryDays] = useWatch({
    control: form.control,
    name: ['price', 'deliveryDays'],
  });
  const setRequestForm = (value: FormValues['requestForm']) =>
    form.setValue('requestForm', value, { shouldDirty: true, shouldValidate: !!value });

  const isActive = offering?.status === ServiceOfferingStatus.Active;
  const needsAffirmation = !offering?.termsAffirmed;
  const [affirmed, setAffirmed] = useState(false);
  const canPublish = (!needsAffirmation || affirmed) && (!licenseEditor || !!licensePreset);
  const save = (publish: boolean) =>
    form.handleSubmit(async (values: FormValues) => {
      await upsert.mutateAsync({
        ...values,
        id: offering?.id,
        publish,
        affirmedTermsVersion: publish && affirmed ? SERVICES_TERMS_VERSION : undefined,
      });
      dialog.onClose();
    });

  return (
    <Modal
      {...dialog}
      size="lg"
      title={offering ? 'Edit service' : copyOf ? 'Duplicate service' : 'New service'}
    >
      <Form form={form}>
        <Stack gap="md">
          <InputText name="title" label="Title" maxLength={SERVICE_TITLE_MAX} withAsterisk />
          <InputTextArea
            name="description"
            label="What the buyer gets"
            autosize
            minRows={3}
            maxLength={SERVICE_DESCRIPTION_MAX}
            withAsterisk
          />
          <InputSimpleImageUpload
            name="coverImage"
            label="Cover image"
            description="Shown at the top of your service card once it has been reviewed."
          />
          <SimpleGrid cols={{ base: 1, sm: 3 }}>
            <InputNumber
              name="price"
              label={requestForm ? 'Base price (Buzz)' : 'Price (Buzz)'}
              min={SERVICE_PRICE_MIN}
              max={SERVICE_PRICE_MAX}
              step={100}
              withAsterisk
            />
            <InputNumber
              name="deliveryDays"
              label="Delivery days"
              min={SERVICE_DELIVERY_DAYS_MIN}
              max={SERVICE_DELIVERY_DAYS_MAX}
              withAsterisk
            />
            <InputNumber
              name="revisionsIncluded"
              label="Revisions"
              min={0}
              max={SERVICE_REVISIONS_MAX}
              withAsterisk
            />
          </SimpleGrid>
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <InputNumber
              name="maxOpenDeals"
              label="Open slots at once"
              inputWrapperOrder={['label', 'input', 'description', 'error']}
              description="How many buyers can have a request open with you."
              min={SERVICE_OPEN_DEALS_MIN}
              max={SERVICE_OPEN_DEALS_MAX}
              withAsterisk
            />
            <InputSelect
              name="previewKind"
              label="Preview you deliver"
              data={previewKindOptions}
              withAsterisk
            />
          </SimpleGrid>
          <InputSelect
            name="declaredNsfwLevel"
            label="Highest rating you deliver"
            description="Buyers only see this service where its rating is allowed. Our content check can rate it higher than you pick, never lower. Changing it later applies to new requests only."
            data={ratingOptions}
            withAsterisk
          />
          {licenseEditor && (
            <>
              <InputSelect
                name="licensePreset"
                label="License for buyers"
                description={
                  (licensePreset && SERVICE_LICENSE_PRESET_TERMS[licensePreset]) ??
                  'What buyers may do with what you deliver. Required to publish.'
                }
                data={licenseOptions}
                withAsterisk
              />
              {licensePreset === ServiceLicensePreset.Custom && (
                <InputTextArea
                  name="licenseCustomText"
                  label="Your license terms"
                  autosize
                  minRows={3}
                  maxLength={SERVICE_LICENSE_CUSTOM_TEXT_MAX}
                  withAsterisk
                />
              )}
              {serviceLicenseHasResaleToggle(licensePreset ?? null) && (
                <InputSwitch name="licenseAllowResale" label={SERVICE_LICENSE_RESALE_LABEL} />
              )}
            </>
          )}
          {licenseEditor && (
            <Input.Wrapper
              label="Request form"
              description="Questions whose answers add to the price and days. Buyers pay the total their answers give."
              error={form.formState.errors.requestForm && 'Give every question and option a label.'}
            >
              <Stack gap="sm" mt="xs">
                <Switch
                  label="Price this service by a request form"
                  checked={!!requestForm}
                  onChange={(e) =>
                    setRequestForm(
                      e.currentTarget.checked
                        ? { questions: [newServiceFormQuestion('pickOne')] }
                        : null
                    )
                  }
                />
                {requestForm && (
                  <ServiceRequestFormEditor
                    value={requestForm}
                    onChange={setRequestForm}
                    base={{ price: price ?? 0, deliveryDays: deliveryDays ?? 0 }}
                  />
                )}
              </Stack>
            </Input.Wrapper>
          )}
          {reviewsNext && (
            <InputCheckbox
              name="allowReviewWork"
              label="Let buyers show the work you deliver in their review"
              description="Only still images from deals that were never disputed, once they pass our checks."
            />
          )}
          {!isActive && needsAffirmation && (
            <SellerAffirmationCheckbox checked={affirmed} onChange={setAffirmed} />
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={dialog.onClose}>
              Cancel
            </Button>
            {isActive ? (
              <Button onClick={save(false)} loading={upsert.isPending}>
                Save changes
              </Button>
            ) : (
              <>
                <Button variant="light" onClick={save(false)} loading={upsert.isPending}>
                  {offering?.status === ServiceOfferingStatus.Paused ? 'Save' : 'Save draft'}
                </Button>
                <Button
                  color="yellow"
                  onClick={save(true)}
                  loading={upsert.isPending}
                  disabled={!canPublish}
                >
                  Publish service
                </Button>
              </>
            )}
          </Group>
        </Stack>
      </Form>
    </Modal>
  );
}
