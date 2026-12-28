package v1models

import (
	"reflect"
	"strings"
	"testing"
)

// A version the viewer may not see (getHiddenModelVersionIds: a poi model's, a Private one) and one
// the statement does not find (unknown, unpublished) get the same 404: the same body, the same status,
// the same headers, in a restricted region as outside one. The app's flagged-visibility and
// private-visibility tests pinned this on the Node handler ("gets the response of an unknown
// version"); with that handler deleted (#12418) this is where it is held. Compared as the route writes
// them: ResponseHeaders over the answer's body and NoStore, the anonymous arm.
func TestServeModelVersionHiddenAnswersAsUnknown(t *testing.T) {
	unknown := func(restricted bool) (*VersionAnswer, string) {
		w := newVersionWorld()
		w.row = nil
		ans, body, err := serveVersion(t, w, VersionRequest{RedHost: true, RegionRestricted: restricted, ServeRegion: true,
			DecideViewer: true})
		if err != nil {
			t.Fatalf("unknown version handed back %v (%s)", err, reason(err))
		}
		return ans, body
	}
	hidden := map[string]func(w *versionWorld){
		"a poi model's version": func(w *versionWorld) {
			w.row["model"] = strings.Replace(w.row["model"].(string), `"poi" : false`, `"poi" : true`, 1)
		},
		"a Private version": func(w *versionWorld) { w.row["availability"] = "Private" },
		"a Private model's version": func(w *versionWorld) {
			w.row["model"] = strings.Replace(w.row["model"].(string), `"availability" : "Public"`, `"availability" : "Private"`, 1)
		},
		"an unpublished version": func(w *versionWorld) { w.unpublished = true },
	}
	viewers := map[string]*VersionViewer{"signed out": nil, "a stranger": {ID: 9}, "a stranger with id 0": {ID: 0}}
	checked := 0
	for _, restricted := range []bool{false, true} {
		want, wantBody := unknown(restricted)
		if !want.NotFound || want.NoStore != restricted {
			t.Fatalf("unknown, restricted %v: %+v", restricted, want)
		}
		wantHeaders := ResponseHeaders(HeaderInput{NoStore: want.NoStore}, []byte(wantBody))
		for name, hide := range hidden {
			for who, viewer := range viewers {
				w := newVersionWorld()
				hide(w)
				ans, body, err := serveVersion(t, w, VersionRequest{RedHost: true, RegionRestricted: restricted, ServeRegion: true,
					DecideViewer: true, Viewer: viewer})
				if err != nil {
					t.Fatalf("%s, %s, restricted %v: handed back %v (%s)", name, who, restricted, err, reason(err))
				}
				headers := ResponseHeaders(HeaderInput{NoStore: ans.NoStore}, []byte(body))
				if body != wantBody || ans.NotFound != want.NotFound || !reflect.DeepEqual(headers, wantHeaders) {
					t.Errorf("%s, %s, restricted %v: %s %+v, want the unknown version's %s %+v", name, who, restricted,
						body, headers, wantBody, wantHeaders)
				}
				checked++
			}
		}
	}
	// Positive control: the same world with nothing hidden is served (a 200), so the 404s above come
	// from what each case hides.
	if ans, _, err := serveVersion(t, newVersionWorld(), VersionRequest{RedHost: true, DecideViewer: true}); err != nil || ans.NotFound {
		t.Fatalf("control: %+v %v, want the 200", ans, err)
	}
	if checked != 24 {
		t.Fatalf("checked %d cases, want 24", checked)
	}
}
