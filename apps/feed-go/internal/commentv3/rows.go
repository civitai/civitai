package commentv3

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"time"
)

// errNull is a NULL in a column that has none.
var errNull = errors.New("null")

// row is read.service.ts's Row (plus rootId, on the replies read).
type row struct {
	id            int
	parentID      *int
	replyToID     *int
	depth         int
	content       string
	createdAt     JSTime
	createdAtKey  string
	updatedAt     JSTime
	pinnedAt      *JSTime
	hidden        bool
	tosViolation  bool
	locked        bool
	reactionCount int
	deletedAt     *JSTime
	userID        int
	username      *string
	userDeletedAt *JSTime
	userImage     *string
	timestampSec  *float64
	rootID        int
}

// pgxRows is a result as column name → value per row.
type pgxRows = []map[string]any

// queryMaps runs one statement and returns its rows by column name.
func queryMaps(ctx context.Context, db Querier, s *stmt) (pgxRows, error) {
	rows, err := db.Query(ctx, s.sql(), s.args...)
	if err != nil {
		return nil, fmt.Errorf("commentv3: query: %w", err)
	}
	defer rows.Close()
	fields := rows.FieldDescriptions()
	var out pgxRows
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, fmt.Errorf("commentv3: row: %w", err)
		}
		m := make(map[string]any, len(fields))
		for i, f := range fields {
			if i < len(vals) {
				m[f.Name] = vals[i]
			}
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("commentv3: rows: %w", err)
	}
	return out, nil
}

// queryRows runs a statement selecting COLUMNS (and rootId on the replies read).
func queryRows(ctx context.Context, db Querier, s *stmt) ([]*row, error) {
	maps, err := queryMaps(ctx, db, s)
	if err != nil {
		return nil, err
	}
	out := make([]*row, len(maps))
	for i, m := range maps {
		r, err := toRow(m)
		if err != nil {
			return nil, err
		}
		out[i] = r
	}
	return out, nil
}

func toRow(m map[string]any) (*row, error) {
	var r row
	var err error
	field := func(name string, f func(any) error) {
		if err != nil {
			return
		}
		if e := f(m[name]); e != nil {
			err = fmt.Errorf("commentv3: column %s: %w", name, e)
		}
	}
	field("id", func(v any) (e error) { r.id, e = toInt(v); return })
	field("parentId", func(v any) (e error) { r.parentID, e = toIntPtr(v); return })
	field("replyToId", func(v any) (e error) { r.replyToID, e = toIntPtr(v); return })
	field("depth", func(v any) (e error) { r.depth, e = toInt(v); return })
	field("content", func(v any) (e error) { r.content, e = toString(v); return })
	field("createdAt", func(v any) (e error) { r.createdAt, e = toJSTime(v); return })
	field("createdAtKey", func(v any) (e error) { r.createdAtKey, e = toString(v); return })
	field("updatedAt", func(v any) (e error) { r.updatedAt, e = toJSTime(v); return })
	field("pinnedAt", func(v any) (e error) { r.pinnedAt, e = toJSTimePtr(v); return })
	field("hidden", func(v any) (e error) { r.hidden, e = toBool(v); return })
	field("tosViolation", func(v any) (e error) { r.tosViolation, e = toBool(v); return })
	field("locked", func(v any) (e error) { r.locked, e = toBool(v); return })
	field("reactionCount", func(v any) (e error) { r.reactionCount, e = toInt(v); return })
	field("deletedAt", func(v any) (e error) { r.deletedAt, e = toJSTimePtr(v); return })
	field("userId", func(v any) (e error) { r.userID, e = toInt(v); return })
	field("username", func(v any) (e error) { r.username, e = toStringPtr(v); return })
	field("userDeletedAt", func(v any) (e error) { r.userDeletedAt, e = toJSTimePtr(v); return })
	field("userImage", func(v any) (e error) { r.userImage, e = toStringPtr(v); return })
	field("timestampSec", func(v any) (e error) { r.timestampSec, e = toFloatPtr(v); return })
	if _, ok := m["rootId"]; ok {
		field("rootId", func(v any) (e error) { r.rootID, e = toInt(v); return })
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}

// The converters take what pgx's Values returns (int32/int64, float64, string, bool, time.Time; an
// enum of a type pgx does not know as its text) and what a JSON-decoded fixture holds (float64,
// string).

func toInt(v any) (int, error) {
	switch t := v.(type) {
	case int32:
		return int(t), nil
	case int64:
		return int(t), nil
	case int:
		return t, nil
	case int16:
		return int(t), nil
	case float64:
		if t != math.Trunc(t) || math.Abs(t) > math.MaxInt32 {
			return 0, fmt.Errorf("not an int: %v", t)
		}
		return int(t), nil
	case nil:
		return 0, errNull
	}
	return 0, fmt.Errorf("unexpected %T", v)
}

func toIntPtr(v any) (*int, error) {
	if v == nil {
		return nil, nil
	}
	n, err := toInt(v)
	return &n, err
}

func toString(v any) (string, error) {
	switch t := v.(type) {
	case string:
		return t, nil
	case []byte:
		return string(t), nil
	case nil:
		return "", errNull
	}
	return "", fmt.Errorf("unexpected %T", v)
}

func toStringPtr(v any) (*string, error) {
	if v == nil {
		return nil, nil
	}
	s, err := toString(v)
	return &s, err
}

func toBool(v any) (bool, error) {
	if b, ok := v.(bool); ok {
		return b, nil
	}
	return false, fmt.Errorf("unexpected %T", v)
}

func toBoolPtr(v any) (*bool, error) {
	if v == nil {
		return nil, nil
	}
	b, err := toBool(v)
	return &b, err
}

func toFloatPtr(v any) (*float64, error) {
	switch t := v.(type) {
	case nil:
		return nil, nil
	case float64:
		return &t, nil
	case float32:
		f := float64(t)
		return &f, nil
	}
	return nil, fmt.Errorf("unexpected %T", v)
}

func toJSTime(v any) (JSTime, error) {
	switch t := v.(type) {
	case time.Time:
		return jsMillis(t), nil
	case string:
		// A fixture's Date, already at JS precision.
		p, err := time.Parse(time.RFC3339Nano, t)
		if err != nil {
			return 0, err
		}
		return JSTime(p.UnixMilli()), nil
	case nil:
		return 0, errNull
	}
	return 0, fmt.Errorf("unexpected %T", v)
}

func toJSTimePtr(v any) (*JSTime, error) {
	if v == nil {
		return nil, nil
	}
	t, err := toJSTime(v)
	return &t, err
}

// jsMillis is the Date node-postgres builds from a timestamp's text (postgres-date): the fraction is
// `1000 * parseFloat(fraction)`, which Date then truncates. Computed the same way, in the same
// float64, so a microsecond fraction lands on Node's millisecond, never one off.
func jsMillis(t time.Time) JSTime {
	sec := t.Unix()
	micros := t.Nanosecond() / 1000
	frac, _ := strconv.ParseFloat("0."+fmt.Sprintf("%06d", micros), 64)
	return JSTime(sec*1000 + int64(math.Trunc(1000*frac)))
}
