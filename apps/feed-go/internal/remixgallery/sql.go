package remixgallery

// The statements; this commit holds only what the tests compile against.

const (
	Surface    = "remixGallery"
	TargetType = "image"
	CardThumbs = 4
)

func entriesSQL([]int, int) (string, []any) { return "", nil }

func storylinesSQL([]int, int, []int) (string, []any) { return "", nil }

func NormalizeSQL(sql string) string { return sql }

func NodeText(sql string) string { return sql }
