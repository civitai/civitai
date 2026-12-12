/** Where the request view shows a withheld output's original: the workflow, and the output's position
 *  among its withheld outputs. The server resolves which blob that is itself. */
export const generationOriginalUrl = (workflowId: string, index: number) =>
  `/api/generation-original/${encodeURIComponent(workflowId)}/${index}`;
