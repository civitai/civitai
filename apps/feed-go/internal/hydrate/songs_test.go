package hydrate

import (
	"strings"
	"testing"
)

// The showcase cache is read by every viewer and picks model covers, so its lookup
// (getImagesForModelVersion with no user) fills it with no song, as Node's does: both write the same key.
func TestVersionImagesHoldNoSongs(t *testing.T) {
	if !strings.Contains(sqlVersionImages, `AND i."type" != 'audio'`) {
		t.Fatalf("the showcase lookup does not leave songs out:\n%s", sqlVersionImages)
	}
}
