package main

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/app-data-go/internal/config"
	"github.com/civitai/civitai/apps/app-data-go/internal/metrics"
	"github.com/civitai/civitai/apps/app-data-go/internal/registration"
)

// THE REGISTRATION as main wires it (startRegistration): the service client's token, minted at the
// relay's endpoint for the relay's resource, on every call; the body of APP_DATA_PUBLIC_URL; every
// call counted; stopped, without a DELETE, when ctx ends.

func TestTheRegistrationIsWiredToTheServiceToken(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if u, _, _ := r.BasicAuth(); u != "svc-client-7a" || r.PostForm.Get("resource") != "https://apps.invalid" {
			w.WriteHeader(400)
			_, _ = io.WriteString(w, `{"error":"unauthorized_client"}`)
			return
		}
		_, _ = io.WriteString(w, `{"access_token":"SVC-JWT-91d0","expires_in":900}`)
	}))
	defer hub.Close()
	var mu sync.Mutex
	var methods, auths []string
	var put []byte
	adapter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		methods, auths = append(methods, r.Method+" "+r.URL.Path), append(auths, r.Header.Get("Authorization"))
		if r.Method == http.MethodPut {
			put = raw
		}
		mu.Unlock()
		w.WriteHeader(201)
		_, _ = io.WriteString(w, `{"leaseId":"lease-1","heartbeatSeconds":60,"ttlSeconds":300}`)
	}))
	defer adapter.Close()

	cfg := &config.Config{
		Relay: &config.Relay{TokenURL: hub.URL, ClientID: "relay-client", ClientSecret: "RELAY-SECRET", Resource: "https://apps.invalid"},
		//nolint:gosec // G101: a synthetic test fixture, not a credential
		Service:      &config.ServiceClient{ClientID: "svc-client-7a", ClientSecret: "SVC-SECRET-e05b"},
		Registration: &config.Registration{URL: adapter.URL + "/registrations/v1", PublicURL: "https://data.example.test/data/v1"},
	}
	m := metrics.New(prometheus.NewRegistry(), func() (int, int, int, int) { return 0, 0, 0, 0 })
	ctx, cancel := context.WithCancel(t.Context())
	svc := serviceSource(ctx, cfg, m, slog.New(slog.DiscardHandler))
	done, err := startRegistration(ctx, cfg, svc, m, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for testutil.ToFloat64(m.Registrations.WithLabelValues(registration.OutcomeRegistered)) != 1 {
		if time.Now().After(deadline) {
			t.Fatal("never registered")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the registration did not stop with ctx")
	}
	want, _ := registration.Body("https://data.example.test/data/v1")
	mu.Lock()
	defer mu.Unlock()
	if len(methods) != 1 || methods[0] != "PUT /registrations/v1/services/"+registration.URN || auths[0] != "Bearer SVC-JWT-91d0" {
		t.Fatalf("🔴 calls %v with %v; want one PUT with the service client's token", methods, auths)
	}
	if string(put) != string(want) {
		t.Fatalf("🔴 the PUT body is not APP_DATA_PUBLIC_URL's: %s", put)
	}
}

func TestNoRegistrationStartsNothing(t *testing.T) {
	m := metrics.New(prometheus.NewRegistry(), func() (int, int, int, int) { return 0, 0, 0, 0 })
	done, err := startRegistration(t.Context(), &config.Config{}, nil, m, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	default:
		t.Fatal("off, the registration's channel is not closed: shutdown would wait on it")
	}
}
