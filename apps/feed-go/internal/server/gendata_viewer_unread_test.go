package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
)

// A signed-in `withMeta=true` whose per-viewer generationDataRequiresLogin evaluation cannot be made is
// answered here — never handed back: Node no longer answers /api/v1/images, so `generation-data-viewer`
// was a 503 — on the per-color answer: counted in the user's window when the color's flag is ON,
// uncounted when it is OFF or UNKNOWN (hasFeature's static answer for an `availability: []` flag).
// Each cause is counted under its own label. Red before the fix: every case was handed back
// (`generation-data-viewer`, proxied, 418 here).
func TestV1MetaViewerUnreadAnsweredOnTheColorAnswer(t *testing.T) {
	tier := "gold"
	user := &auth.SessionUser{ID: 9, Tier: &tier}
	// A session entry whose tier is a number: fliptuser.TargetFromSession's doubt.
	doubtful, err := auth.SessionUserFrom(9, map[string]any{"id": 9, "tier": 5})
	if err != nil {
		t.Fatal(err)
	}
	if _, doubt := doubtful.FliptTarget(); doubt == "" {
		t.Fatal("control: the doubtful session has no doubt")
	}

	// The production reader: a read past its deadline starts the backoff, so the request after it is
	// answered ErrBackoff without a read (the burst shape: one slow read, then every uncached viewer).
	reads := 0
	backingOff := fliptuser.NewUserFlag(func(context.Context, string, map[string]string) (bool, error) {
		reads++
		return false, context.DeadlineExceeded
	})
	if _, err := backingOff.Enabled(context.Background(), "8", nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("control: priming read err %v, want the deadline", err)
	}
	if _, err := backingOff.Enabled(context.Background(), "9", fliptuser.AnonymousContext("")); !errors.Is(err, fliptuser.ErrBackoff) {
		t.Fatalf("control: err %v, want ErrBackoff", err)
	}

	const userKey = "public-api:rate-limit:images-meta:user:9"
	for _, color := range []struct {
		name      string
		gate      func() *GenerationDataGate
		wantCount int64
	}{
		{"color on", func() *GenerationDataGate { return gateWith(t, []string{"", "green", "blue", "red"}) }, 1},
		{"color off", func() *GenerationDataGate { return gateWith(t, nil) }, 0},
		{"color unknown", func() *GenerationDataGate { return gateWith(t, nil, "", "green", "blue", "red") }, 0},
	} {
		for _, c := range []struct {
			name  string
			flag  UserFlagReader
			user  *auth.SessionUser
			cause string
		}{
			{"read failed", &fakeViewerFlag{err: errors.New("flipt down")}, user, V1MetaViewerUnreadReadFailed},
			{"client deadline", &fakeViewerFlag{err: context.DeadlineExceeded}, user, V1MetaViewerUnreadReadFailed},
			{"backing off after a failed read", backingOff, user, V1MetaViewerUnreadReadFailed},
			{"targeting property of an unknown type", &fakeViewerFlag{on: true}, doubtful, V1MetaViewerUnreadTargetingDoubt},
		} {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			rate := newFakeRate()
			s.V1MetaRate = rate
			s.GenerationData = color.gate()
			s.GenerationDataViewer = c.flag
			s.V1ImagesServeMetaViewer = true
			s.computeV1Fn = func(ctx context.Context, r *http.Request) (*computed, error) {
				mark, err := s.v1MetaDecision(ctx, r, c.user, true)
				if err != nil {
					return nil, err
				}
				out := &computed{payload: []byte(v1ListBody)}
				if mark {
					out.v1Meta = &v1MetaCharge{user: c.user}
				}
				return out, nil
			}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?limit=10&withMeta=true", nil,
				map[string]string{"Cf-Connecting-Ip": "203.0.113.7"}))
			if w.Code != http.StatusOK || w.Body.String() != v1ListBody || up.count() != 0 {
				t.Errorf("%s: code %d body %q proxied %d, want the computed page answered here", c.name, w.Code, w.Body.String(), up.count())
			}
			if got := routeFallbacks(t, reg, EndpointV1Images, "generation-data-viewer"); got != 0 {
				t.Errorf("%s: generation-data-viewer = %v, want 0", c.name, got)
			}
			if got := rate.count(userKey); got != color.wantCount {
				t.Errorf("%s / %s: user window %d, want %d", color.name, c.name, got, color.wantCount)
			}
			if got := rate.count("public-api:rate-limit:images-meta:ip:203.0.113.7"); got != 0 {
				t.Errorf("%s: address window %d, want uncounted", c.name, got)
			}
			for _, cause := range V1MetaViewerUnreadCauses {
				want := 0.0
				if cause == c.cause {
					want = 1
				}
				v, found := metricValue(t, reg, "feed_go_v1_images_meta_viewer_unread_total",
					map[string]string{EndpointLabel: EndpointV1Images, "cause": cause})
				if !found || v != want {
					t.Errorf("%s: unread{cause=%q} = %v (found %v), want %v", c.name, cause, v, found, want)
				}
			}
		}
	}
	if reads != 1 {
		t.Fatalf("the backing-off reader read Flipt %d times, want only the priming read", reads)
	}
}

// Both causes are exported at 0 from the start, so the first one in a pod reads as an increase.
func TestV1MetaViewerUnreadSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, cause := range []string{"read-failed", "targeting-doubt"} {
		v, found := metricValue(t, reg, "feed_go_v1_images_meta_viewer_unread_total",
			map[string]string{EndpointLabel: EndpointV1Images, "cause": cause})
		if !found || v != 0 {
			t.Errorf("unread{cause=%q} = %v (found %v), want an exported 0", cause, v, found)
		}
	}
}
