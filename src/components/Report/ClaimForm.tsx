import { createReportForm } from '~/components/Report/create-report-form';
import { InputText } from '~/libs/form/inputs/InputText';
import { InputTextArea } from '~/libs/form/inputs/InputTextArea';
import { reportClaimDetailsSchema } from '~/server/schema/report.schema';

export const ClaimForm = createReportForm({
  schema: reportClaimDetailsSchema,
  Element: () => (
    <>
      <InputText name="email" label="Email" withAsterisk />
      <InputTextArea name="comment" label="Comment (optional)" />
    </>
  ),
});
