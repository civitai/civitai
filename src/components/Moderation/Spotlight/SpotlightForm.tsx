import { Button, Group, SimpleGrid, Stack } from '@mantine/core';
import { useState } from 'react';
import type {
  SpotlightFormInput,
  SpotlightRow,
  SpotlightSurface,
} from '~/components/Moderation/Spotlight/spotlight.api';
import {
  ENTITY_DESCRIPTION,
  ENTITY_LABEL,
  spotlightFormSchema,
  spotlightFormValues,
} from '~/components/Moderation/Spotlight/spotlight.api';
import { Form } from '~/libs/form/components/Form';
import { useForm } from '~/libs/form/hooks/useForm';
import { InputCheckbox } from '~/libs/form/inputs/InputCheckbox';
import { InputText } from '~/libs/form/inputs/InputText';
import { SPOTLIGHT_HOOK_MAX, SPOTLIGHT_TITLE_MAX } from '~/server/schema/landing-spotlight.schema';

type Props = {
  surface: SpotlightSurface;
  row?: SpotlightRow;
  submitLabel: string;
  /** Resolves true when the write took, which resets a create form. */
  onSubmit: (values: SpotlightFormInput) => Promise<boolean>;
  onCancel?: () => void;
};

export function SpotlightForm({ surface, row, submitLabel, onSubmit, onCancel }: Props) {
  const form = useForm({
    schema: spotlightFormSchema(surface),
    defaultValues: spotlightFormValues(row),
  });
  const [submitting, setSubmitting] = useState(false);

  // The write helpers take the typed values and build the payload themselves, so the form hands them
  // its input rather than the parsed output.
  const handleSubmit = async () => {
    setSubmitting(true);
    const ok = await onSubmit(form.getValues());
    setSubmitting(false);
    if (ok && !row) form.reset(spotlightFormValues());
  };

  return (
    <Form form={form} onSubmit={handleSubmit}>
      <Stack gap="sm">
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
          <InputText name="title" label="Title" withAsterisk maxLength={SPOTLIGHT_TITLE_MAX} />
          <InputText
            name="entityId"
            label={ENTITY_LABEL[surface]}
            description={ENTITY_DESCRIPTION[surface]}
            withAsterisk
            inputMode="numeric"
          />
        </SimpleGrid>
        <InputText name="hook" label="Hook" maxLength={SPOTLIGHT_HOOK_MAX} />
        {surface === 'Models' && (
          <>
            <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="sm">
              <InputText
                name="coverImageId"
                label="Cover image id"
                withAsterisk
                inputMode="numeric"
              />
              <InputText name="modelVersionId" label="Version id" inputMode="numeric" />
              <InputText name="articleId" label="Article id" inputMode="numeric" />
            </SimpleGrid>
            <InputCheckbox name="isLaunch" label="New launch" />
          </>
        )}
        <Group gap="xs">
          <Button type="submit" loading={submitting}>
            {submitLabel}
          </Button>
          {onCancel && (
            <Button variant="default" onClick={onCancel} disabled={submitting}>
              Cancel
            </Button>
          )}
        </Group>
      </Stack>
    </Form>
  );
}
