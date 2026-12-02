package server

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// EmptyHydratePerMinute is the empty-hydrate log lines per endpoint per minute (EventLog.EmptyHydrate):
// low, as a sample of the request shapes whose feed page the replica hydrates none of.
const EmptyHydratePerMinute = 6

// eventEmptyHydrate is the empty-hydrate line's kind (part of the limiter's key).
const eventEmptyHydrate = "empty_hydrate"

// EmptyHydrate logs one feed page the replica hydrated none of: the endpoint, the request's filter
// keys that are keys of the route's schema (sorted; never a value), how many other keys it carried,
// and how many ids the feed listed, at EmptyHydratePerMinute per endpoint.
func (l *EventLog) EmptyHydrate(ctx context.Context, endpoint string, keys []string, other, ids int) {
	ok, suppressed := l.allow(eventKey{kind: eventEmptyHydrate, mode: "serve", endpoint: endpoint}, EmptyHydratePerMinute)
	if !ok {
		return
	}
	attrs := []any{"mode", "serve", "endpoint", endpoint, "keys", strings.Join(keys, ","), "other_keys", other, "ids", ids}
	attrs = traceAttrs(ctx, attrs)
	if suppressed > 0 {
		attrs = append(attrs, "suppressed", suppressed)
	}
	l.Log.InfoContext(ctx, "empty_hydrate", attrs...)
}

// emptyHydrateEndpoints are the routes whose feed pages report an empty hydrate.
var emptyHydrateEndpoints = map[string]bool{EndpointAsPosts: true, EndpointInfinite: true, EndpointV1Images: true}

// withEmptyHydrateNote sets the empty-hydrate hook on ctx for endpoint's request r: the keys are read
// only when a page is empty (rarely), from r itself.
func (s *Server) withEmptyHydrateNote(ctx context.Context, endpoint string, r *http.Request) context.Context {
	if !emptyHydrateEndpoints[endpoint] {
		return ctx
	}
	return feed.WithEmptyHydrateNote(ctx, func(ctx context.Context, ids int) {
		keys, other := requestFilterKeys(endpoint, r)
		s.events().EmptyHydrate(ctx, endpoint, keys, other, ids)
	})
}

// requestFilterKeys is r's input keys that are keys of endpoint's schema, sorted, and the count of
// any others (a key outside the schema is the client's own text: counted, never written). The tRPC
// routes read the input envelope (getInfiniteImagesSchema); /api/v1/images its query.
func requestFilterKeys(endpoint string, r *http.Request) ([]string, int) {
	var all []string
	var known func(string) bool
	if endpoint == EndpointV1Images {
		for k := range r.URL.Query() {
			all = append(all, k)
		}
		known = feed.V1SchemaKey
	} else {
		m, err := trpc.ParseInput(r)
		if err != nil {
			return nil, 0
		}
		for k := range m {
			all = append(all, k)
		}
		known = inputschema.Get(inputschema.InfiniteImages).Has
	}
	keys := []string{}
	other := 0
	for _, k := range all {
		if known(k) {
			keys = append(keys, k)
		} else {
			other++
		}
	}
	sort.Strings(keys)
	return keys, other
}
