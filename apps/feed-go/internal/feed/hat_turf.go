package feed

import "time"

// The Hat Turf sorts and Show filters on a signed-in viewer's main feed (InfinitePorts.HatTurf).
//
// getInfiniteImagesHandler (src/server/controllers/image.controller.ts:536-542) acts on them only
// when `turfEvent` is set: the hat-turf feed flags are on for the viewer and getHatTurfFeedEvent
// (src/server/events/turf/turf-feed.ts:35-76) finds a registered event with a `turf` config that
// isRunning (turf.service.ts:196-197: mode not 'off', startDate <= now < endDate) and that the viewer
// plays. With it null the handler strips the keys and serves the feed without them (image.controller.ts:
// 543-551, 646-656), exactly what HatTurfIgnored serves where Node never asks.
//
// Whether a viewer plays reads per-viewer Flipt flags (hatTurfFeedCard, hatTurfFeedSorts, and in
// shadow mode the event's tester flag) that feed-go cannot evaluate as Node's engine does, then
// User.settings, then pages from the turf rank in Redis. None of that is read here: while an event can
// be running, the request keeps its `infinite-hat-turf` hand-back. Outside every event's window no
// viewer plays whatever the flags, the live override or the database say, so the answer is the feed
// without the keys for everyone.

// turfEventWindow is one registered event with a `turf` config: its startDate and (exclusive) endDate.
type turfEventWindow struct {
	name       string
	start, end time.Time
}

// turfEvents mirrors the events in `events` (src/server/events/registered-events.ts) that carry a `turf` config,
// with their dates: birthday2026 (birthday2026.event.ts `turf:`, its startDate/endDate copied from
// BIRTHDAY_2026_STARTS_AT / _ENDS_AT in src/shared/constants/birthday2026.constants.ts).
// TestTurfEventsMirrorNode reads those files and fails when this list and theirs disagree.
var turfEvents = []turfEventWindow{
	{name: "birthday2026", start: time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC), end: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)},
}

// turfPlayerTTL is PLAYER_TTL_MS (turf-feed.ts:25): each Node server reuses a viewer's
// getHatTurfFeedEvent answer for this long, so an event found just before its end is still acted on
// for up to this long after it.
const turfPlayerTTL = 60 * time.Second

// turfClockSkew widens each window on both sides for the difference between this host's clock and
// a Node server's: the hand-back is kept a little longer, never shorter.
const turfClockSkew = 5 * time.Minute

// turfEventMayRun reports whether any Node server can be acting on a turf event at now: inside an
// event's [startDate, endDate + turfPlayerTTL) widened by turfClockSkew. False is exact: no Node
// server answers a Hat Turf key with anything but the feed without it.
func turfEventMayRun(now time.Time) bool {
	for _, e := range turfEvents {
		if !now.Before(e.start.Add(-turfClockSkew)) && now.Before(e.end.Add(turfPlayerTTL+turfClockSkew)) {
			return true
		}
	}
	return false
}
