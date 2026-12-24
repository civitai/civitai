/**
 * Licences a user must accept, once, before generating with a base model or training on an AI
 * Toolkit ecosystem. Each
 * acceptance is recorded on the user (`settings.generationLicenseAcceptances[key]`) with the terms
 * version, and the generate and training submit paths refuse a submission without it. Bump
 * `version` when the wording changes, so everyone is asked again for the new text.
 */
export type GenerationLicenseTerms = {
  key: string;
  version: number;
  baseModels: readonly string[];
  /** The AI Toolkit training ecosystems that train these base models' weights. */
  trainingEcosystems: readonly string[];
  title: string;
  licenseName: string;
  licenseUrl: string;
  intro: string;
  /** Each is shown as its own line and must stand alone. */
  restrictions: readonly string[];
};

export const GENERATION_LICENSE_TERMS: readonly GenerationLicenseTerms[] = [
  {
    key: 'minimax-h3-image-community-license',
    version: 1,
    baseModels: ['MiniMax H3 Image'],
    trainingEcosystems: ['minimaxh3image'],
    title: 'MiniMax-H3-Image licence terms',
    licenseName:
      'MiniMax-H3-Image Community License Agreement, including its Acceptable Use Policy',
    // Pinned to the 10 Nov 2026 revision, so the terms accepted stay the terms linked.
    licenseUrl:
      'https://huggingface.co/MiniMaxAI/MiniMax-H3-Image/blob/492fd8c4eca666f1085f57e30738c1e0d86b3439/LICENSE',
    intro:
      'MiniMax-H3-Image is licensed under the MiniMax-H3-Image Community License Agreement, Copyright © 2026 MiniMax. All Rights Reserved. When you generate with it, its use restrictions (Section V) and Acceptable Use Policy (Exhibit A) apply to you, except the territory limits in Section V.4 and Exhibit A item 1, which are not part of these terms.',
    restrictions: [
      'You will follow those use restrictions and the Acceptable Use Policy.',
      'You may not use MiniMax-H3-Image or anything it generates to improve any other AI model.',
    ],
  },
];

const termsByBaseModel = new Map(
  GENERATION_LICENSE_TERMS.flatMap((terms) => terms.baseModels.map((b) => [b, terms] as const))
);

/** The terms a base model requires, by its exact name. */
export function getBaseModelLicenseTerms(
  baseModel: string | undefined
): GenerationLicenseTerms | undefined {
  return baseModel ? termsByBaseModel.get(baseModel) : undefined;
}

const termsByTrainingEcosystem = new Map(
  GENERATION_LICENSE_TERMS.flatMap((terms) =>
    terms.trainingEcosystems.map((eco) => [eco.toLowerCase(), terms] as const)
  )
);

export function getTrainingLicenseTerms(
  trainingEcosystem: string | undefined
): GenerationLicenseTerms | undefined {
  return trainingEcosystem
    ? termsByTrainingEcosystem.get(trainingEcosystem.toLowerCase())
    : undefined;
}

export type GenerationLicenseAcceptance = { version: number; acceptedAt: Date | string };

/** An acceptance of an older version does not count: the user agreed to different words. */
export function hasAcceptedGenerationLicense(
  acceptances: Record<string, GenerationLicenseAcceptance | undefined> | undefined,
  terms: GenerationLicenseTerms
): boolean {
  const acceptance = acceptances?.[terms.key];
  return !!acceptance && acceptance.version >= terms.version && !!acceptance.acceptedAt;
}

export const GENERATION_LICENSE_NOT_ACCEPTED = 'GENERATION_LICENSE_NOT_ACCEPTED';
