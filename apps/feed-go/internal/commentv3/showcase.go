package commentv3

import "time"

// The handler asks getCosmeticsAndProfilePicturesForUsers for each author's `showcaseHat`
// (src/server/events/showcase-hat.ts, getShowcaseHatsForUsers). Outside SHOWCASE_EVENT's window
// (isShowcaseLive, src/shared/constants/showcase-hat.constants.ts) that read answers `{}` before
// reading anything, so every author's showcaseHat is null whatever the flags, caches or database say;
// inside it the answer depends on the event's flag and the showcase-hat cache, which this port does
// not read. So the port writes null, and hands the request back (ReasonShowcaseWindow) while any
// Node server can be inside the window.

// showcaseStart and showcaseEnd are SHOWCASE_EVENT's startDate and (exclusive) endDate:
// BIRTHDAY_2026_STARTS_AT and BIRTHDAY_2026_ENDS_AT (src/shared/constants/birthday2026.constants.ts).
// TestShowcaseWindowMirrorsNode reads both files and fails when they move.
var (
	showcaseStart = time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	showcaseEnd   = time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
)

// showcaseClockSkew widens the window on both sides for the difference between this host's clock and
// a Node server's: the hand-back is kept a little longer, never shorter.
const showcaseClockSkew = 5 * time.Minute

// ShowcaseMayBeLive reports whether a Node server can be inside the showcase window at now. False is
// exact: no Node server answers a showcase hat then.
func ShowcaseMayBeLive(now time.Time) bool {
	return !now.Before(showcaseStart.Add(-showcaseClockSkew)) && now.Before(showcaseEnd.Add(showcaseClockSkew))
}
