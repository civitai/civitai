package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
)

// generationDataRequiresLogin is read from Flipt (FLIPT_URL) under the Node app's key, once per host
// color, as Node evaluates it for a signed-out request: entity `anonymous`, `isLoggedIn` false, the
// `domain` property (none for a host with no color) and FLIPT_DEPLOYMENT_ID. The flag's rules target
// `domain`, so each color reads its own answer. Without FLIPT_URL nothing is read and there is no gate.
func TestGenerationDataGate(t *testing.T) {
	var (
		mu    sync.Mutex
		asked []string
	)
	fsrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			FlagKey  string            `json:"flagKey"`
			EntityID string            `json:"entityId"`
			Context  map[string]string `json:"context"`
		}
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &body)
		keys := make([]string, 0, len(body.Context))
		for k, v := range body.Context {
			keys = append(keys, k+"="+v)
		}
		sort.Strings(keys)
		mu.Lock()
		asked = append(asked, body.FlagKey+" "+body.EntityID+" "+strings.Join(keys, ","))
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"enabled": body.Context["domain"] == "red"})
	}))
	t.Cleanup(fsrv.Close)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	if g, err := generationDataGate(ctx, loadConfig(t, map[string]string{}), log); g != nil || err != nil {
		t.Fatalf("no FLIPT_URL: %v, %v; want no gate", g, err)
	}
	cfg := loadConfig(t, map[string]string{"FLIPT_URL": fsrv.URL, "FLIPT_DEPLOYMENT_ID": "deploy-7"})
	g, err := generationDataGate(ctx, cfg, log)
	if g == nil || err != nil {
		t.Fatalf("gate %v, %v; want one", g, err)
	}
	for _, sw := range g.Switches() {
		sw.Refresh(ctx)
	}
	for color, want := range map[string]bool{"red": true, "green": false, "blue": false, "": false} {
		sw := g.Switches()[color]
		if sw.On() != want || sw.Off() == want {
			t.Errorf("%q: on=%v off=%v, want on=%v", color, sw.On(), sw.Off(), want)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	seen := map[string]bool{}
	for _, a := range asked {
		seen[a] = true
	}
	for _, want := range []string{
		"generation-data-requires-login anonymous deploymentId=deploy-7,domain=red,isLoggedIn=false",
		"generation-data-requires-login anonymous deploymentId=deploy-7,domain=green,isLoggedIn=false",
		"generation-data-requires-login anonymous deploymentId=deploy-7,domain=blue,isLoggedIn=false",
		"generation-data-requires-login anonymous deploymentId=deploy-7,isLoggedIn=false",
	} {
		if !seen[want] {
			t.Errorf("Flipt was not asked %q (asked %v)", want, asked)
		}
	}
}
