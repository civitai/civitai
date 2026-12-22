export type Collector = {
  userId: number;
  username: string | null;
  image: string | null;
  /** When it first went into one of their public collections. */
  collectedAt: string;
  /** Public collections of theirs that hold it. */
  collections: number;
  /** The first few of those collections, oldest add first. */
  named: { id: number; name: string }[];
  banned: boolean;
  /** Follows the owner now: `UserEngagement` keeps no history. */
  follows: boolean;
};

export type CollectorPage = {
  /** Distinct accounts with it in a public collection of theirs, not counting the creator. */
  total: number;
  collectors: Collector[];
  next: number | null;
  prev: number | null;
};
