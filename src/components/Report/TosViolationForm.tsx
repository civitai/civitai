import { Radio, Stack } from '@mantine/core';
import { createReportForm } from '~/components/Report/create-report-form';
import { useReportTarget } from '~/components/Report/report-target.context';
import { InputRadioGroup } from '~/libs/form/inputs/InputRadioGroup';
import { InputTextArea } from '~/libs/form/inputs/InputTextArea';
import {
  MINOR_VIOLATION,
  REAL_PERSON_VIOLATION,
  TOS_VIOLATIONS,
  reportTosViolationDetailsSchema,
} from '~/server/schema/report.schema';

export const TosViolationForm = createReportForm({
  schema: reportTosViolationDetailsSchema,
  Element: ({ context }) => {
    const violation = context.form.watch('violation');
    const realPerson = violation === REAL_PERSON_VIOLATION;
    const isSong = !!useReportTarget()?.song;
    const violations = isSong
      ? TOS_VIOLATIONS.filter((v) => v !== MINOR_VIOLATION)
      : TOS_VIOLATIONS;

    return (
      <>
        <InputRadioGroup name="violation" label="Violation" withAsterisk>
          <Stack>
            {violations.map((value) => (
              <Radio key={value} value={value} label={value} />
            ))}
          </Stack>
        </InputRadioGroup>
        {realPerson && (
          <InputTextArea
            name="comment"
            label="Who is this?"
            withAsterisk
            placeholder="Name of the person or any additional information related to them"
          />
        )}
      </>
    );
  },
});
