/** The queue of users' disputes of a blocked generation, and one dispute. Client-safe. */
export const GENERATION_DISPUTES_PATH = '/generation/disputes';
export const generationDisputeUrl = (id: number) => `${GENERATION_DISPUTES_PATH}/${id}`;

/** Rows per page of the dispute queue. */
export const GENERATION_DISPUTE_PAGE_SIZE = 50;
