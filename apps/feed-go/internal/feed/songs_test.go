package feed

import (
	"strings"
	"testing"
)

// Songs are served to every viewer: no page query leaves them out, signed out or signed in, on the
// music feed (types audio) or a mixed one.
func TestBuildServesSongs(t *testing.T) {
	for name, q := range map[string]*ImagesQuery{
		"signed out, music feed": {Limit: 5, Sort: SortNewest, BrowsingLevel: 1, Types: []string{"audio"}},
		"signed in, music feed":  {Limit: 5, Sort: SortNewest, BrowsingLevel: 1, Types: []string{"audio"}, ViewerID: 7},
		"signed out, mixed":      {Limit: 5, Sort: SortNewest, BrowsingLevel: 1},
		"model gallery":          {Limit: 5, BrowsingLevel: 1, ModelVersionID: 60, ViewerID: 7},
	} {
		if b := q.Build(); strings.Contains(b.SQL, `'audio'`) {
			t.Errorf("%s: a song clause:\n%s", name, b.SQL)
		}
	}
}
