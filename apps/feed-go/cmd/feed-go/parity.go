package main

import (
	"fmt"
	"net/url"
	"slices"
	"strings"

	"go.opentelemetry.io/otel/propagation"

	"github.com/civitai/civitai/apps/feed-go/internal/server"
)

// newServeParity is the serve-side parity sampler (server.ServeParity, DESIGN.md §7.2) for
// FEED_GO_SERVE_PARITY_SAMPLE_RATE and the per-endpoint FEED_GO_SERVE_PARITY_ENDPOINT_RATES (rates): nil
// (off) when every rate is 0, the default, or with no upstream at all.
// Its replays reach the Node app each route hands its fallbacks to: target (FEED_GO_FALLBACK_URL) for
// the tRPC routes, v1Target (FEED_GO_V1_FALLBACK_URL) for the public model routes; a nil one leaves
// its routes unreplayed (site search is not replayed: its Node implementation is deleted). Each goes
// through the fallback proxy code but its own instance with no error hook: a replay's failure is its
// outcome (feed_go_serve_parity_total), never a fallback proxy error.
func newServeParity(rate float64, rates map[string]float64, target, v1Target *url.URL, prop propagation.TextMapPropagator) *server.ServeParity {
	anyRate := rate > 0
	for _, r := range rates {
		anyRate = anyRate || r > 0
	}
	if !anyRate || (target == nil && v1Target == nil) {
		return nil
	}
	p := &server.ServeParity{
		Rate:    rate,
		Rates:   rates,
		Queue:   make(chan struct{}, server.DefaultServeParityWorkers),
		Timeout: server.DefaultServeParityTimeout,
	}
	if target != nil {
		p.Upstream = fallbackProxy(target, fallbackIdleTimeout, nil, prop)
	}
	if v1Target != nil {
		p.V1Upstream = fallbackProxy(v1Target, fallbackIdleTimeout, nil, prop)
	}
	return p
}

// validateParityRates refuses FEED_GO_SERVE_PARITY_ENDPOINT_RATES naming an endpoint the sampler does
// not replay (server.ParityEndpoints): a rate for a route nobody replays is a deployment that has not
// caught up with a release (a Node implementation deleted, its route taken out of the list), and startup
// says so rather than replay nothing at a rate someone chose.
func validateParityRates(rates map[string]float64) error {
	for endpoint := range rates {
		if !slices.Contains(server.ParityEndpoints, endpoint) {
			return fmt.Errorf("FEED_GO_SERVE_PARITY_ENDPOINT_RATES names %q, which the serve-side parity sampler does not replay (%s)",
				endpoint, strings.Join(server.ParityEndpoints, ", "))
		}
	}
	return nil
}

// withModelVersionsKeys turns on the model-versions route's signed key replays
// (FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS, on, signed under secret) on the sampler p, only while that
// route is replayed (server.ParityEndpoints). It is not since its Node implementation was deleted
// (DESIGN.md §20.8, §37.6), so the switch is accepted and does nothing: p is returned unchanged, and
// the startup log reads it off. p nil (the sampler off) stays nil.
func withModelVersionsKeys(p *server.ServeParity, on bool, secret string) *server.ServeParity {
	if p == nil || !on || !slices.Contains(server.ParityEndpoints, server.EndpointV1ModelVersions) {
		return p
	}
	p.V1ModelVersionsKeys, p.KeyReplaySecret = true, secret
	return p
}

// withImagesParity adds the public images route's replay upstream (FEED_GO_SERVE_PARITY_V1_IMAGES) to
// the sampler p: its own proxy instance to target (FEED_GO_V1_IMAGES_FALLBACK_URL, the Node app the
// route hands back to), with no error hook, as newServeParity's. p nil (the sampler off) stays nil:
// the switch turns on no sampler of its own.
func withImagesParity(p *server.ServeParity, target *url.URL, prop propagation.TextMapPropagator) *server.ServeParity {
	if p == nil || target == nil {
		return p
	}
	p.V1ImagesUpstream = fallbackProxy(target, fallbackIdleTimeout, nil, prop)
	return p
}
