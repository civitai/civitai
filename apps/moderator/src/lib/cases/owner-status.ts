/**
 * Why a target still counts as up although it is off the site: its status lets the owner put it back.
 * A moderator's unpublish without a reason lands at plain Unpublished too, so this names the status,
 * not who set it.
 */
export const ownerStatusNote = (status: string) =>
  status === 'Unpublished'
    ? 'Unpublished without a violation reason, so its owner can republish it.'
    : status === 'AiNotVerified'
    ? 'Blocked only until its AI use is verified, which lifts it without a moderator.'
    : `${status}, so its owner can still publish it.`;
