import { collectionSemanticEligibleText } from '~/server/services/semantic-collection-eligibility';

export const publicImageCollectionEligibility = () =>
  `${collectionSemanticEligibleText()}
  AND c.availability = 'Public' AND c.mode IS DISTINCT FROM 'Contest' AND c.mode IS DISTINCT FROM 'Folder'`;
