/** Where the request view shows a withheld output's original: the workflow and the output's blob. The
 *  server serves it only while it is still one of that workflow's withheld outputs. */
export const generationOriginalUrl = (workflowId: string, blobId: string) =>
  `/api/generation-original/${encodeURIComponent(workflowId)}/${encodeURIComponent(blobId)}`;
