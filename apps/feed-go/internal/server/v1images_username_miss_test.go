package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS: the legacy path's 404 to a username neither database has
// (getAllImagesUncaptured's throwNotFoundError('User not found'), handleEndpointError's
// `{"message":"User not found"}` under noStore), written here with the wrapper's headers and Next's
// ETag (userNotFoundETag, v1models_input_answer_test.go), counted fixed_answer, nothing proxied. Off,
// the v1-username-miss fallback, proxied. Red before the change: proxied with the switch on too.
func TestV1ImagesServeUsernameMissAnswer(t *testing.T) {
	err := nodeanswer.Wrap(fallback.New("v1-username-miss"), nodeanswer.Answer{
		Kind: nodeanswer.V1ImagesUserNotFound, Status: 404, Body: []byte(userNotFoundBody), CacheControl: "no-store, max-age=0",
	})
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = func(context.Context, *http.Request) (*computed, error) { return nil, err }
		s.V1ImagesServeUsernameMiss = on
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?ids=10&username=nobody", nil, nil))
		if !on {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, "v1-username-miss") != 1 {
				t.Errorf("off: code=%d proxied=%d, want 418, 1", w.Code, up.count())
			}
			continue
		}
		checkAnswer(t, "user not found", w, 404,
			restHeaders(map[string]string{"cache-control": "no-store, max-age=0", "etag": userNotFoundETag, "content-type": "application/json; charset=utf-8"}), userNotFoundBody)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Images) != 1 {
			t.Errorf("proxied=%d fixed=%v, want 0, 1", up.count(), fixedCount(t, reg, EndpointV1Images))
		}
	}
}

// The kind is the images route's alone: the same answer on /api/v1/models is not written by this
// switch (that route's own username switch decides its kind).
func TestV1ImagesUserNotFoundIsTheImagesRoutesKind(t *testing.T) {
	s := &Server{V1ImagesServeUsernameMiss: true}
	if !s.fixedAnswerOn(nodeanswer.V1ImagesUserNotFound) {
		t.Fatal("the switch does not turn its kind on")
	}
	if s.fixedAnswerOn(nodeanswer.V1ModelsUserNotFound) {
		t.Fatal("the images switch turned the models route's kind on")
	}
	for endpoint, kinds := range v1FixedKinds {
		has := false
		for _, k := range kinds {
			has = has || k == nodeanswer.V1ImagesUserNotFound
		}
		if has != (endpoint == EndpointV1Images) {
			t.Errorf("%s answers v1-images-user-not-found: %v", endpoint, has)
		}
	}
}

// feed_go_v1_images_username_miss_total is seeded at 0 on the images route for every outcome.
func TestV1ImagesUsernameMissCounterSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, o := range feed.UsernameMissOutcomes {
		v, found := metricValue(t, reg, "feed_go_v1_images_username_miss_total", map[string]string{"feed_endpoint": EndpointV1Images, "outcome": o})
		if !found || v != 0 {
			t.Errorf("outcome %s: %v (found %v), want an exported 0", o, v, found)
		}
	}
}
