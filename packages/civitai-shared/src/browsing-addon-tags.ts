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

/** Tags that set an image's minor flag on their own when its scan reads them. Kept apart from
 *  `minorRelatedTagIds`: a ruling's tag disable reads that list, and a spread here would let a
 *  ruling re-rate an image these tags block. */
export const explicitMinorTagIds = [
  114467, //loli
  124418, //lolicon
  6641, //shota
  190195, //shotacon
  161828, //aged down
  163790, //oppai loli
  164048, //child on child
];
