package commentv3

type cursor struct {
	start  bool
	key    string
	legacy bool
	count  int
	id     int
}

// parseCursor (placeholder).
func parseCursor(k Sort, raw string) (cursor, bool) { return cursor{}, false }
