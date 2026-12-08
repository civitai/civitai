// Tags the main app's DEFAULT browsing add-ons hide models by. The live add-ons are a Redis value that
// can differ; Creator Studio's "listed on" badges follow these defaults.

/** Hidden from every browsing level, like a POI model. */
export const peopleBrowsingTagIds = [
  5161, //actor
  5162, //actress
  5188, //celebrity
  5249, //real person
  130818, //porn actress
  130820, //adult actress
  133182, //porn star
  130401, //deepfake
  110980, //public figure
];

/** Hidden from mature browsing, like a minor-flagged model. */
export const childBrowsingTagIds = [
  5351, //child
  306619, //child present
  154326, //toddler
  161829, //male child
  163032, //female child
];

/** Every minor-related tag: the mature-browsing set above, and those that only block their own tag
 *  page. A moderator's ruling that an image does not show a minor disables these on it. */
export const minorRelatedTagIds = [
  ...childBrowsingTagIds,
  114467, //loli
  6641, //shota
  115249, //teenager
];

/** Tags that set an image's minor flag on their own. A ruling disables `minorRelatedTagIds` and
 *  re-rates the image without them, so a new id here must stay out of that list (114467 and 6641
 *  were in both before this list existed). */
export const explicitMinorTagIds = [114467, 124418, 6641, 190195, 161828, 163790, 164048];
