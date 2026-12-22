package browsing

// Feed types and sorts as src/components/Filters/sort-availability.ts names them.
const (
	FeedImages      = "images"
	FeedVideos      = "videos"
	FeedMusic       = "music"
	FeedModelImages = "modelImages"

	sortNewest        = "Newest"
	sortOldest        = "Oldest"
	sortMostReactions = "Most Reactions"
	sortMostPlayed    = "Most Played"
)

// SortAvailability is the viewer as the sort rule reads it: from the session, the host and the region,
// never from the request input.
type SortAvailability struct {
	IsModerator bool
	CanViewNsfw bool
	ShowNsfw    bool
}

// ResolveFeedSort is resolveFeedSort (sort-availability.ts) for every sort but Hot, which this service
// hands to Node before it gets here. A sort the viewer's feed menu withholds is served as Most Reactions.
// Its cases are src/components/Filters/__tests__/sort-availability.parity.json, which the TS test reads too.
func ResolveFeedSort(feedType, sort string, a SortAvailability) string {
	switch feedType {
	case FeedImages, FeedVideos, FeedMusic, FeedModelImages:
	default:
		return sort
	}
	// Only songs have plays: every other feed serves Most Reactions, moderators included.
	if sort == sortMostPlayed {
		if feedType == FeedMusic {
			return sort
		}
		return sortMostReactions
	}
	if a.IsModerator {
		return sort
	}
	if !a.CanViewNsfw && (sort == sortNewest || sort == sortOldest) {
		return sortMostReactions
	}
	if (feedType == FeedImages || feedType == FeedVideos) && !a.ShowNsfw && sort == sortNewest {
		return sortMostReactions
	}
	return sort
}

// SortByRegion reports whether ResolveFeedSort's answer for this request turns on the region alone: the
// host allows mature content, and a restricted region would be served a different sort. The edge cache
// keys on the URL, not the region, so such an answer must not be cached there.
func SortByRegion(feedType, sort string, a SortAvailability, hostCanViewNsfw bool) bool {
	if !hostCanViewNsfw {
		return false
	}
	a.CanViewNsfw = true
	open := ResolveFeedSort(feedType, sort, a)
	a.CanViewNsfw = false
	return open != ResolveFeedSort(feedType, sort, a)
}

// FeedSortExempt is feedSortExempt (src/server/utils/image-feed-sort.ts): a feed the sort rule does not
// apply to. A collection, whose menu offers every sort, and the session user's own media, which the
// owner pickers ask for in Newest order. sessionUserID is 0 without an authorized session. Its cases are
// the `exempt` cases of sort-availability.parity.json.
func FeedSortExempt(collectionID, userID, sessionUserID int) bool {
	if collectionID != 0 {
		return true
	}
	return sessionUserID != 0 && userID == sessionUserID
}
