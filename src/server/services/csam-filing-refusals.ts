// A CSAM filing that names nothing sendable is refused before anything is written: it could never
// produce a CyberTip, while filing it still removes the account. Wording cleared by Legal.

export const CSAM_IMAGE_FILING_NO_IMAGE_REFUSAL =
  'Nothing was filed: none of these images exist anymore. If you saw apparent CSAM in them, flag the account to the CSAM reporter so a report can still be made from the account details. Otherwise use the normal ban path.';

export const CSAM_GENERATED_IMAGE_FILING_NO_FILE_REFUSAL =
  'Nothing was filed: no generated file URL was given. If you saw apparent CSAM, flag the account to the CSAM reporter so a report can still be made from the account details. Otherwise add the orchestrator URLs, or use the normal ban path.';
