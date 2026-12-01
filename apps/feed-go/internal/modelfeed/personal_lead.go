package modelfeed

import (
	"context"
	"errors"
	"math"
	"strconv"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// PersonalHotLeadEligible reports whether Node would evaluate the `personal-hot-lead` flag for this
// input and shape the page with its answer: getPersonalLeadIdsForFeed
// (src/server/controllers/model.controller.ts), on ANY page. Page 1 leads with the viewer's picks;
// every later page drops the ids of the viewer's cached lead from the stream, so a later page this
// service served would differ too. Node also requires a signed-in session or full-scope user key
// (every viewer this service resolves is one) and a browsing level; the level is not checked here,
// so a request Node would refuse the lead for lack of one is a superset this side can only
// over-report (and over-reporting costs a fallback, never a page that differs from Node's).
//
// `followed` (truthy), a non-empty `ids` (`input.ids?.length`: an empty list keeps the lead), a
// non-empty `query` and a truthy `hidden` are checked, for when their ports read them (otherwise
// ParseWith falls back on each).
//
// It gates the model-getall-personal-hot-lead fallback, and the ports that answer those pages
// instead (later pages, page 1: DESIGN.md §15.2.3).
func (in *Input) PersonalHotLeadEligible() bool {
	return in.Sort == SortHot &&
		in.Username == "" && in.User == "" && in.CollectionID == 0 && !in.Favorites && !in.Archived &&
		!in.Followed && len(in.IDs) == 0 && in.Query == "" && !in.Hidden
}

// The personal Hot lead on a later page (FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR, DESIGN.md §15.2.3).
const (
	// ReasonPersonalHotLead is a viewer the flag is on for, on a page this service does not serve for
	// them: page 1 while FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1 is off (and, with it on, a shadow
	// sample whose lead is not cached); every later page while the cursor-page switch is off.
	ReasonPersonalHotLead = "model-getall-personal-hot-lead"
	// ReasonPersonalLeadReadFailed is a later page whose cached lead could not be read (no reader, or a
	// Redis error): Node answers its own read's failure with no exclusion, which this side cannot tell
	// from a lead it failed to see, so the page is handed back.
	ReasonPersonalLeadReadFailed = "model-getall-personal-hot-lead-read-failed"
	// ReasonPersonalLeadUndecodable is a later page whose cached lead is not a packed list of int4
	// integers (empty, undecodable, or an element that is not one): Node evicts an undecodable entry
	// and no writer produces the rest, so the page is handed back rather than guessed.
	ReasonPersonalLeadUndecodable = "model-getall-personal-hot-lead-undecodable"
)

// PersonalLeadKey is REDIS_KEYS.CACHES.PERSONAL_HOT_LEAD (packages/civitai-redis/src/client.ts):
// getPersonalLeadModelIds caches a viewer's lead ids at `<key>:<userId>:<browsingLevel>`, packed.
const PersonalLeadKey = "packed:caches:personal-hot-lead"

// PersonalLeadCacheKey is getPersonalLeadModelIds' key for a viewer at a browsing level, with the cache
// key prefix (hydrate.PackedReader.Prefix).
func PersonalLeadCacheKey(prefix string, userID, browsingLevel int) string {
	return prefix + PersonalLeadKey + ":" + strconv.Itoa(userID) + ":" + strconv.Itoa(browsingLevel)
}

// PersonalLeads reads a viewer's cached lead ids (implemented by *PackedPersonalLeads).
type PersonalLeads interface {
	// LeadIDs is what getPersonalLeadModelIds answers a later page (`firstPage: false`): the cached
	// list when the entry is one, and an empty list for a missing entry or any value that is not a
	// list (`Array.isArray(cached)` false). A read error or an undecodable entry is a fallback.
	LeadIDs(ctx context.Context, userID, browsingLevel int) ([]int, error)
}

// PackedPersonalLeads is getPersonalLeadModelIds' cache. A later page only reads it (LeadIDs); page 1
// with FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1 on also writes the lead it computes (WriteLead,
// personal_lead_page1.go), as Node's page 1 does.
type PackedPersonalLeads struct {
	Redis  redis.UniversalClient
	Prefix string
}

// LeadIDs implements PersonalLeads.
func (p *PackedPersonalLeads) LeadIDs(ctx context.Context, userID, browsingLevel int) ([]int, error) {
	if p == nil || p.Redis == nil {
		return nil, fallback.New(ReasonPersonalLeadReadFailed)
	}
	raw, err := p.Redis.Get(ctx, PersonalLeadCacheKey(p.Prefix, userID, browsingLevel)).Bytes()
	if errors.Is(err, redis.Nil) {
		return []int{}, nil
	}
	if err != nil {
		return nil, leadReadError{fallback.Wrap(ReasonPersonalLeadReadFailed, err)}
	}
	return parsePersonalLead(raw)
}

// parsePersonalLead reads one packed entry as a later page does: a list of integers is the lead; any
// other decoded value is no lead (`Array.isArray(cached)` false: `[]`); an entry that does not decode,
// or a list holding anything but int4 integers, is ReasonPersonalLeadUndecodable.
func parsePersonalLead(raw []byte) ([]int, error) {
	if len(raw) == 0 {
		return nil, fallback.New(ReasonPersonalLeadUndecodable)
	}
	v, err := hydrate.Unpack(raw)
	if err != nil {
		return nil, fallback.New(ReasonPersonalLeadUndecodable)
	}
	list, ok := v.([]any)
	if !ok {
		return []int{}, nil
	}
	out := make([]int, 0, len(list))
	for _, e := range list {
		f, ok := hydrate.Float(e)
		if !ok || f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return nil, fallback.New(ReasonPersonalLeadUndecodable)
		}
		out = append(out, int(f))
	}
	return out, nil
}

// leadFirst is getModelsFeed's `[...new Set([...leadIds, ...officialIds])]`: the lead's ids, then the
// official ones, each id once, first occurrence kept.
func leadFirst(lead, official []int) []int {
	if len(lead) == 0 {
		return official
	}
	seen := make(map[int]bool, len(lead)+len(official))
	out := make([]int, 0, len(lead)+len(official))
	for _, list := range [][]int{lead, official} {
		for _, id := range list {
			if !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out
}

// leadReadError is a per-viewer lead read the cache answered with an error: Node's
// clusterCacheGuard.readOr gives 'unavailable', which getPersonalLeadModelIds answers with no lead (no
// compute, no write) on page 1 and no exclusion on a later page. Its reason is the wrapped fallback's
// (ReasonPersonalLeadReadFailed), so with Config.ServePersonalLeadFailed off it hands back as before.
type leadReadError struct{ error }

func (e leadReadError) Unwrap() error { return e.error }

// leadReadUnavailable reports whether err is a leadReadError.
func leadReadUnavailable(err error) bool {
	var le leadReadError
	return errors.As(err, &le)
}

// personalLeadUnavailable is Config.ServePersonalLeadFailed's answer to a lead read error err: true
// (counted lead-unavailable) when the switch is on, err is a leadReadError and the request is live.
func personalLeadUnavailable(ctx context.Context, d *Deps, err error) bool {
	if !d.Config.ServePersonalLeadFailed || ctx.Err() != nil || !leadReadUnavailable(err) {
		return false
	}
	d.observePersonalLead("lead-unavailable")
	return true
}
