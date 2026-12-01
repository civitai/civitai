package server

import (
	"errors"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_SERVE_OWN_USERNAME behind the signed-in session path, on the real port (configured
// without image URLs, so a request past every viewer check ends at `v1-models-unconfigured-urls`): on,
// a `username` filter naming the viewer goes on to the port; a viewer whose username is not ASCII is
// handed back `v1-models-signed-in-own-username-unicode`; off, today's
// `v1-models-signed-in-own-username`. feed_go_v1_models_list_own_username_total counts the two
// hand-backs by outcome; a request whose filter names someone else is never counted.
func TestServeV1ModelsListOwnUsername(t *testing.T) {
	f := newComputeFixture(t)
	putSession(t, f, 47, map[string]any{"id": 47, "username": "Viewer_C"})
	putSession(t, f, 48, map[string]any{"id": 48, "username": "Vïewer_D"})
	const list = "/api/v1/models?limit=2"
	for _, tc := range []struct {
		name    string
		on      bool
		user    int
		target  string
		reason  string
		outcome string // "" = not counted
	}{
		{"on: the viewer's own username reaches the port", true, 47, list + "&username=viewer_c", "v1-models-unconfigured-urls", ""},
		{"on: as typed with a space", true, 47, list + "&username=Viewer%20C", "v1-models-unconfigured-urls", ""},
		{"on: a non-ASCII viewer username", true, 48, list + "&username=vewer_d", "v1-models-signed-in-own-username-unicode", V1ModelsOwnUsernameUnicode},
		{"on: someone else's username", true, 47, list + "&username=someone", "v1-models-unconfigured-urls", ""},
		{"off: the viewer's own username", false, 47, list + "&username=viewer_c", "v1-models-signed-in-own-username", V1ModelsOwnUsernameOff},
		{"off: someone else's username", false, 47, list + "&username=someone", "v1-models-unconfigured-urls", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1Server(t, reg, true)
			s.computeV1ModelsFn = nil // the real compute
			s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: v1models.Config{BaseURL: "https://s.example", ServeOwnUsername: tc.on}}}
			s.Resolver = f.s.Resolver
			s.V1ListAnonSessions, s.V1ListSignedIn = true, true
			s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request(tc.target, map[string]string{"Cookie": "civ-token=" + f.token(t, tc.user)}))
			if up.count() != 1 {
				t.Fatalf("proxied=%d, want 1", up.count())
			}
			if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
				t.Fatalf("fallback{%s} = %v, want 1", tc.reason, n)
			}
			for _, o := range []string{"answered", "unicode", "off"} {
				want := 0.0
				if o == tc.outcome {
					want = 1
				}
				v, found := metricValue(t, reg, "feed_go_v1_models_list_own_username_total", map[string]string{"feed_endpoint": EndpointV1Models, "outcome": o})
				if !found || v != want {
					t.Fatalf("own_username{%s} = %v (exported %v), want %v", o, v, found, want)
				}
			}
		})
	}
}

// countOwnUsername's answered arm: an answer ServeList marked (Answer.OwnUsername) is counted
// answered; an unmarked answer and any other fallback are not counted.
func TestCountOwnUsername(t *testing.T) {
	for _, c := range []struct {
		name    string
		ans     *v1models.Answer
		err     error
		outcome string
	}{
		{"a marked answer", &v1models.Answer{OwnUsername: true}, nil, "answered"},
		{"an unmarked answer", &v1models.Answer{}, nil, ""},
		{"the unicode hand-back", nil, fallback.New("v1-models-signed-in-own-username-unicode"), "unicode"},
		{"the off hand-back", nil, fallback.New("v1-models-signed-in-own-username"), "off"},
		{"another fallback", nil, fallback.New("v1-models-signed-in-moderator"), ""},
		{"an error", nil, errors.New("x"), ""},
	} {
		reg := prometheus.NewRegistry()
		s := &Server{Metrics: NewMetrics(reg)}
		s.countOwnUsername(c.ans, c.err)
		for _, o := range []string{"answered", "unicode", "off"} {
			want := 0.0
			if o == c.outcome {
				want = 1
			}
			if v, _ := metricValue(t, reg, "feed_go_v1_models_list_own_username_total", map[string]string{"feed_endpoint": EndpointV1Models, "outcome": o}); v != want {
				t.Errorf("%s: %s = %v, want %v", c.name, o, v, want)
			}
		}
	}
}
