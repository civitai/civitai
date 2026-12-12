/**
 * The evidence `appBlocksAuthorCredentialRefusal` reads for its one personal-key exception: an App
 * submit from GitHub Actions. No imports, so the credential rule can read it without loading the
 * verifier (jose, Flipt, Redis).
 *
 * A grant pairs the repository of a VERIFIED GitHub Actions OIDC token (signature, issuer,
 * audience, expiry and replay already checked by `verifyGithubActionsOidcToken`) with the
 * repository the app's owner LINKED (`actions-repository-link.service.ts`), or `null` when the app
 * has no link. The rule allows the submit only when both GitHub ids match.
 *
 * 🔴 ONLY `issueActionsSubmitGrant` MAKES ONE, and the rule refuses any object it did not make
 * (`isIssuedActionsSubmitGrant`). So a credential context cannot carry a grant built from a
 * client's claim, a request body or a spread copy: the one caller is
 * `authorizeActionsRunSubmit`, which runs after the token was verified.
 */

/** A GitHub repository as GitHub's numeric ids (they survive a rename; a name does not). */
export type ActionsRepositoryIds = {
  /** GitHub's numeric repository id, as a decimal string. */
  repositoryId: string;
  /** GitHub's numeric id of the repository's owner, as a decimal string. */
  repositoryOwnerId: string;
};

export type ActionsSubmitGrant = Readonly<{
  /** The repository of the verified token's run. */
  run: Readonly<ActionsRepositoryIds>;
  /** The repository the app's owner linked, or null when the app has none. */
  linked: Readonly<ActionsRepositoryIds> | null;
}>;

/**
 * Whether two repositories are the same GitHub repository: the repository id AND the owner id. A
 * transferred repository keeps its id but gets a new owner id, so the id alone is not enough.
 */
export function sameActionsRepository(a: ActionsRepositoryIds, b: ActionsRepositoryIds): boolean {
  return a.repositoryId === b.repositoryId && a.repositoryOwnerId === b.repositoryOwnerId;
}

const issued = new WeakSet<object>();

/** Make a grant. Call it only with a VERIFIED token's repository (see the module header). */
export function issueActionsSubmitGrant(
  run: ActionsRepositoryIds,
  linked: ActionsRepositoryIds | null
): ActionsSubmitGrant {
  const grant: ActionsSubmitGrant = Object.freeze({
    run: Object.freeze({
      repositoryId: run.repositoryId,
      repositoryOwnerId: run.repositoryOwnerId,
    }),
    linked: linked
      ? Object.freeze({
          repositoryId: linked.repositoryId,
          repositoryOwnerId: linked.repositoryOwnerId,
        })
      : null,
  });
  issued.add(grant);
  return grant;
}

/** Whether `issueActionsSubmitGrant` made this object. */
export function isIssuedActionsSubmitGrant(grant: unknown): grant is ActionsSubmitGrant {
  return typeof grant === 'object' && grant !== null && issued.has(grant);
}
