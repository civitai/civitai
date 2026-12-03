import {
  MARKETPLACE_CATEGORIES,
  isMarketplaceCategory,
} from '@civitai/shared/marketplace-categories';
import type { AssistantTool, ToolResult } from './tool';

/**
 * An OFFER to set the open app's store-listing text in its `block.manifest.json`: description,
 * tagline, category, the source repository link (`repository`) and the issue tracker link (`bugs`).
 * An on-site listing takes these only from the manifest, when a moderator approves a version that
 * has them; the listing editor cannot change them on the listing. The call writes nothing: the user
 * sees a card with the old and new values, and only their press writes the file. The page's card
 * checks each value as a submit would and refuses one that a submit would refuse. The category is
 * also checked here, against the same set (`MARKETPLACE_CATEGORIES`): a refused call is an error the
 * model reads and retries, where a refused card leaves the user stuck.
 */
export const UPDATE_LISTING_TEXT = 'update_listing_text' as const;

/** The manifest keys this tool sets, in the order the card lists them. */
export const LISTING_TEXT_FIELDS = [
  'description',
  'tagline',
  'category',
  'repository',
  'bugs',
] as const;
export type ListingTextField = (typeof LISTING_TEXT_FIELDS)[number];
export type ListingTextChanges = Partial<Record<ListingTextField, string>>;

export const NO_APP_FOR_LISTING_TEXT = 'No app is open, so there is no listing text to change.';
export const NO_LISTING_TEXT_CHANGES =
  'Give at least one of description, tagline, category, repository or bugs.';
export const ONLY_LISTING_TEXT_FIELDS =
  'update_listing_text sets only description, tagline, category, repository and bugs in block.manifest.json.';
/**
 * A category outside the store's set. The tool refuses it itself, so the model reads why and calls
 * again with one of them, rather than offering a card that can only refuse it.
 */
export const LISTING_CATEGORY_REFUSED = `category must be one of ${MARKETPLACE_CATEGORIES.join(
  ', '
)}. Call update_listing_text again with one of them.`;

/** `value` as one of the store's categories (lowercased: the set is), or null. */
export function listingCategoryOf(value: string): string | null {
  const category = value.trim().toLowerCase();
  return isMarketplaceCategory(category) ? category : null;
}

/** What an `update_listing_text` call returns; the page shows the card for it. */
export interface ListingTextOffer {
  awaitsUser: true;
  /** This offer's id: the page shows a button only for an offer it heard of live. */
  listingText: string;
  app: string;
  /** The new values, trimmed, by manifest key. */
  changes: ListingTextChanges;
  note: string;
}

/** The changes in `value`, or null unless it names at least one known key, each a string. */
function changesOf(value: unknown): ListingTextChanges | null {
  if (!value || typeof value !== 'object') return null;
  const changes: ListingTextChanges = {};
  for (const [key, text] of Object.entries(value)) {
    if (!(LISTING_TEXT_FIELDS as readonly string[]).includes(key)) return null;
    if (typeof text !== 'string') return null;
    changes[key as ListingTextField] = text;
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

/** The offer a finished call made, or null: refused, failed, a subagent's, or another tool. */
export function listingTextOfferOf({
  name,
  output,
  isError,
  refused,
  stopped,
  subagent,
}: ToolResult): ListingTextOffer | null {
  if (name !== UPDATE_LISTING_TEXT || isError || refused !== undefined || stopped) return null;
  if (subagent !== undefined) return null;
  const offer = output as Partial<ListingTextOffer> | null | undefined;
  if (offer?.awaitsUser !== true || typeof offer.listingText !== 'string') return null;
  if (typeof offer.app !== 'string' || !offer.app) return null;
  const changes = changesOf(offer.changes);
  if (!changes) return null;
  return { ...(offer as ListingTextOffer), changes };
}

export const LISTING_TEXT_NOTE =
  'The user now sees a card with the old and new values and a button. Nothing changes until they press it, and the card says if Civitai would refuse a value. Tell them that in one short sentence; your reply ends here.';

export function createListingTextTools({
  current,
  nextId,
}: {
  /** The open app's key, or null. */
  current: () => string | null;
  /** Ids the offers are named by; per page or run, so an offer from elsewhere never matches. */
  nextId: () => string;
}): Record<string, AssistantTool> {
  const update_listing_text: AssistantTool = {
    description:
      'Offer to set the open app’s store-listing text in block.manifest.json: description, tagline (one line), category, repository (the public source repository link) and bugs (the issue tracker or support link). Pass only the keys to change, with their exact new text. It changes nothing itself: the user sees a card with the old and new values and a button, and only their press writes them. The store listing takes them only when a moderator approves the next version the user submits.',
    activity: 'Preparing the listing text…',
    inputSchema: {
      properties: {
        description: { type: 'string', description: 'What the app does, for its store page.' },
        tagline: { type: 'string', description: 'One short line under the app’s name.' },
        category: {
          type: 'string',
          enum: [...MARKETPLACE_CATEGORIES],
          description: 'The store category, one of these exactly.',
        },
        repository: {
          type: 'string',
          description: 'The public source repository, https://<host>/<owner>/<repo>.',
        },
        bugs: { type: 'string', description: 'Where people report problems, an https link.' },
      },
    },
    execute(input) {
      const app = current();
      if (!app) throw new Error(NO_APP_FOR_LISTING_TEXT);
      const changes: ListingTextChanges = {};
      for (const [key, value] of Object.entries(input ?? {})) {
        if (value === undefined) continue;
        if (!(LISTING_TEXT_FIELDS as readonly string[]).includes(key))
          throw new Error(ONLY_LISTING_TEXT_FIELDS);
        if (typeof value !== 'string' || !value.trim())
          throw new Error(`${key} must be text that is not blank.`);
        if (key === 'category') {
          const category = listingCategoryOf(value);
          if (!category) throw new Error(LISTING_CATEGORY_REFUSED);
          changes.category = category;
          continue;
        }
        changes[key as ListingTextField] = value.trim();
      }
      if (Object.keys(changes).length === 0) throw new Error(NO_LISTING_TEXT_CHANGES);
      const offer: ListingTextOffer = {
        awaitsUser: true,
        listingText: nextId(),
        app,
        changes,
        note: LISTING_TEXT_NOTE,
      };
      return offer;
    },
  };
  return { [UPDATE_LISTING_TEXT]: update_listing_text };
}
