package commentv3

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// A cursor is `<key>_<id>`: the last row's createdAt to the microsecond (Newest, Oldest; a legacy
// cursor to the millisecond) or reaction count (Most Reactions), and its id. `start` continues from
// the first unpinned row.
//
// read.service.ts parses the id and the count with JS Number(), which also takes " 7", "0x7", "7.0"
// and "1e3", and lets Postgres refuse an id past int4. This port takes the plain spellings only:
// digits, within int4. Anything else is handed back for Node to answer (as it does, with its own
// error for a cursor it refuses), never refused here.
type cursor struct {
	start  bool
	key    string // the createdAt key, as sent
	legacy bool   // a millisecond key: compared at millisecond precision
	count  int    // Most Reactions
	id     int
}

const fromStart = "start"

var (
	microsecondKey = regexp.MustCompile(`^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$`)
	millisecondKey = regexp.MustCompile(`^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`)
	plainInt       = regexp.MustCompile(`^[0-9]{1,10}$`)
)

// int4 parses a plain non-negative integer that fits Postgres' int4.
func int4(s string) (int, bool) {
	if !plainInt.MatchString(s) {
		return 0, false
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n > math.MaxInt32 {
		return 0, false
	}
	return int(n), true
}

// parseCursor parses a cursor for sort k; ok false hands the request back.
func parseCursor(k Sort, raw string) (c cursor, ok bool) {
	if raw == fromStart {
		return cursor{start: true}, true
	}
	at := strings.LastIndexByte(raw, '_')
	if at < 1 {
		return cursor{}, false
	}
	key := raw[:at]
	if c.id, ok = int4(raw[at+1:]); !ok {
		return cursor{}, false
	}
	if k == SortMostReactions {
		if c.count, ok = int4(key); !ok {
			return cursor{}, false
		}
		return c, true
	}
	layout := "2006-01-02T15:04:05.000000Z"
	switch {
	case microsecondKey.MatchString(key):
	case millisecondKey.MatchString(key):
		layout, c.legacy = "2006-01-02T15:04:05.000Z", true
	default:
		return cursor{}, false
	}
	// A date that does not exist (Feb 30, hour 24): Node's own check refuses it.
	if _, err := time.Parse(layout, key); err != nil {
		return cursor{}, false
	}
	c.key = key
	return c, true
}

// cursorOf is the sort's `cursorOf` for one row.
func cursorOf(k Sort, r *row) string {
	if k == SortMostReactions {
		return strconv.Itoa(r.reactionCount) + "_" + strconv.Itoa(r.id)
	}
	return r.createdAtKey + "_" + strconv.Itoa(r.id)
}
