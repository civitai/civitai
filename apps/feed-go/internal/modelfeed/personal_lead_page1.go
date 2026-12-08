package modelfeed

import (
	"context"
	"errors"
	"math"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The personal Hot lead on page 1 (FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1, DESIGN.md §15.2.3): Node's
// getPersonalLeadModelIds with `firstPage: true` and computePersonalLead / pickPersonalLead
// (src/server/services/model.service.ts, "Personalised Hot lead"), ported. The constants are Node's
// PERSONAL_LEAD_* values.
const (
	// personalLeadK is PERSONAL_LEAD_K: at most this many lead models.
	personalLeadK = 6
	// personalLeadStakeLimit is PERSONAL_LEAD_STAKE_LIMIT: listModelStake's per-type cap.
	personalLeadStakeLimit = 500
	// personalLeadBudget is PERSONAL_LEAD_BUDGET_MS: the compute races this; past it the page has no
	// lead and the empty lead is cached for personalLeadTimeoutTTL.
	personalLeadBudget = 150 * time.Millisecond
	// personalLeadTTL is PERSONAL_LEAD_TTL_S: how long a computed lead is cached.
	personalLeadTTL = time.Hour
	// personalLeadTimeoutTTL is PERSONAL_LEAD_TIMEOUT_TTL_S: how long a timed-out (empty) lead is cached.
	personalLeadTimeoutTTL = 60 * time.Second
	// personalLeadCandidatesFresh is PERSONAL_LEAD_CANDIDATES_FRESH_MS: a candidate entry older than this
	// is stale (Node then serves it and refreshes it in the background).
	personalLeadCandidatesFresh = 5 * time.Minute
	// personalLeadCandidatesL1 is PERSONAL_LEAD_CANDIDATES_L1_MS: the per-process copy of the global list.
	personalLeadCandidatesL1 = 60 * time.Second
	// personalLeadWriteTimeout bounds the lead's cache write, as the app's cluster-cache guard bounds
	// writeBestEffort (REDIS_CACHE_READ_DEADLINE_MS, 250 by default). The write is best effort.
	personalLeadWriteTimeout = 250 * time.Millisecond
	// personalLeadHalfLife is PERSONAL_LEAD_HALF_LIFE_MS and personalLeadFollowMaxAge is
	// PERSONAL_LEAD_FOLLOW_MAX_AGE_MS: the recency weighting, pinned on both sides by the shared fixture
	// testdata/personal_lead_vectors.json. A like or favourite halves in weight every half-life; a
	// follow older than the cap no longer feeds the creator arm.
	personalLeadHalfLife     = 30 * 24 * time.Hour
	personalLeadFollowMaxAge = 180 * 24 * time.Hour
	// personalLeadFollowsBudget is PERSONAL_LEAD_FOLLOWS_BUDGET_MS: past it follows are dropped
	// ("follows-timeout") so the lead is still cached for personalLeadTTL, not retried after
	// personalLeadTimeoutTTL.
	personalLeadFollowsBudget = 100 * time.Millisecond
	// personalLeadFollowsLimit is PERSONAL_LEAD_FOLLOWS_LIMIT: the newest follows read.
	personalLeadFollowsLimit = 1000
)

// PersonalLeadMissCases are the cases counted in feed_go_personal_lead_miss_total: a stale candidate
// list served, a missing or unreadable one answered with no lead, a hidden-preferences field read from
// the database, a compute or lead read failure answered as Node does (ServePersonalLeadFailed), and a
// follow read past its budget.
var PersonalLeadMissCases = []string{"candidates-stale", "candidates-missing", "candidates-unavailable", "hidden-filled",
	"compute-failed", "follows-timeout", "lead-unavailable"}

// PersonalLeadComputeOutcomes label page 1's lead computes, observed by Deps.ObservePersonalLeadCompute
// (feed_go_personal_lead_compute_seconds): a lead computed inside personalLeadBudget, the budget
// passed (the page served with no lead), no candidate list, a compute that failed or handed back, and
// a request cancelled before either finished. A cached lead is no compute and is not observed.
var PersonalLeadComputeOutcomes = []string{"computed", "timeout", "no-candidates", "failed", "canceled"}

// errNoPersonalLeadCandidates is computePersonalLead's `'no-candidates'`: getPersonalLeadCandidates
// gave null (no entry, or a read the cache guard could not answer). getPersonalLeadModelIds then
// returns no lead and writes nothing. Not a fallback.
var errNoPersonalLeadCandidates = errors.New("personal lead: no candidate list")

func (s *PersonalLeadStore) observe(miss string) {
	if s.Observe != nil {
		s.Observe(miss)
	}
}

// PersonalLeadCandidatesKey is REDIS_KEYS.CACHES.PERSONAL_HOT_LEAD_CANDIDATES
// (packages/civitai-redis/src/client.ts): the global candidate list `{ data, cachedAt }`, packed.
const PersonalLeadCandidatesKey = "packed:caches:personal-hot-lead-candidates"

// Page 1's hand-backs. Each is a case Node answers from a read or a write this service does not make,
// so the page is proxied and Node answers it as it always has.
const (
	// ReasonPersonalLeadCandidates is a candidate list that is missing, stale, unreadable or not the
	// shape Node writes. Node serves a stale entry while it refreshes the list in the background (a
	// missing one gives no lead); this service never refreshes it, so handing the page back is what
	// keeps the list refreshed while page 1 is served here.
	ReasonPersonalLeadCandidates = "model-getall-personal-hot-lead-candidates"
	// ReasonPersonalLeadHidden is a viewer whose hidden-preferences hash lacks a field
	// getAllHiddenForUser fills from the database (and writes back), or holds one this service cannot
	// read as Node does.
	ReasonPersonalLeadHidden = "model-getall-personal-hot-lead-hidden"
	// ReasonPersonalLeadFailed is a compute that failed here (a database error). Node answers its own
	// failure with no lead and no cache write; this side cannot tell its failure from one Node would
	// not have, so the page is handed back.
	ReasonPersonalLeadFailed = "model-getall-personal-hot-lead-failed"
)

// PersonalLeadCandidate is one row of listRecentlyVersionedModels as the candidate entry holds it.
type PersonalLeadCandidate struct {
	ModelID int
	UserID  int
	// HotScore is `hotScore ?? 0` (byHot's key).
	HotScore float64
	// VersionPublishedMs is toMs(versionPublishedAt): epoch milliseconds, 0 for null.
	VersionPublishedMs int64
	VersionNsfwLevel   int
}

// PersonalLeadStake is one listModelStake row: a like (Muted false) or a Favorite / Notify / Mute
// engagement (Muted for Mute, Notify for Notify: an explicit ask for new versions, so it does not decay).
type PersonalLeadStake struct {
	ModelID int
	UserID  int
	// TouchedMs is toMs(touchedAt): epoch milliseconds.
	TouchedMs int64
	Muted     bool
	Notify    bool
}

// PersonalLeadFollow is one listRecentFollows row: a creator the viewer follows and when.
type PersonalLeadFollow struct {
	UserID     int
	FollowedMs int64
}

// PersonalLeadHidden is what computePersonalLead reads of getAllHiddenForUser: the hidden models, and
// the hidden, blocked and blocked-by users (one set, as pickPersonalLead's hiddenUserIds).
type PersonalLeadHidden struct {
	ModelIDs []int
	UserIDs  []int
}

// PersonalLeadSources are computePersonalLead's reads (implemented by *PersonalLeadStore). A fallback
// error from one hands the page back; any other error is ReasonPersonalLeadFailed.
type PersonalLeadSources interface {
	// Candidates is getPersonalLeadCandidates: the global list (fresh only, unless ServeCandidatesMiss).
	Candidates(ctx context.Context) ([]PersonalLeadCandidate, error)
	// Stake is listModelStake on the replica: likes, then Favorite, Notify and Mute engagements.
	Stake(ctx context.Context, userID int) ([]PersonalLeadStake, error)
	// Follows is listRecentFollows: the creators the viewer followed after sinceMs.
	Follows(ctx context.Context, userID int, sinceMs int64) ([]PersonalLeadFollow, error)
	// Hidden is getAllHiddenForUser's hidden models and users.
	Hidden(ctx context.Context, userID int) (PersonalLeadHidden, error)
}

// PersonalLeadCache is getPersonalLeadModelIds' per-viewer entry (implemented by *PackedPersonalLeads).
type PersonalLeadCache interface {
	// FirstPageLead is the entry as page 1 reads it: hit with the ids when it is a list (Node's
	// `Array.isArray(cached)`), no hit for a missing entry or any other decoded value (page 1 then
	// computes). A read error or an undecodable entry is a fallback.
	FirstPageLead(ctx context.Context, userID, browsingLevel int) (ids []int, hit bool, err error)
	// WriteLead caches ids for the viewer at the level for ttl, best effort.
	WriteLead(ctx context.Context, userID, browsingLevel int, ids []int, ttl time.Duration)
}

// PersonalLeadPage1 is page 1's lead: the per-viewer cache and the compute's reads.
type PersonalLeadPage1 struct {
	Cache   PersonalLeadCache
	Sources PersonalLeadSources
}

// personalLeadFirstPage is getPersonalLeadIdsForFeed for a flagged viewer's page 1
// (getPersonalLeadModelIds, `firstPage: true`): the cached lead when the entry is a list; otherwise
// the lead computed under personalLeadBudget and cached (personalLeadTTL), or, past the budget, no
// lead, cached as `[]` for personalLeadTimeoutTTL. A level of 0 is Node's `!browsingLevel`: no lead.
//
// Node answers a failed compute and a missing candidate list with no lead and no write; here a failed
// compute is handed back (ReasonPersonalLeadFailed), and so is a missing list unless
// PersonalLeadStore.ServeCandidatesMiss answers it as Node does (errNoPersonalLeadCandidates), as is a read Node
// would have filled (a hidden-preferences or follows miss). noCompute (a shadow sample) hands back a
// page whose entry is not cached, rather than computing and writing a lead Node did not.
func personalLeadFirstPage(ctx context.Context, d *Deps, req Request, level int) ([]int, error) {
	if req.Input.Cursor != "" || req.Viewer == nil {
		return nil, fallback.New(ReasonPersonalHotLead)
	}
	if level == 0 {
		return nil, nil
	}
	p := d.PersonalLeadPage1
	if p == nil || p.Cache == nil || p.Sources == nil {
		return nil, fallback.New(ReasonPersonalHotLead)
	}
	userID := req.Viewer.ID
	ids, hit, err := p.Cache.FirstPageLead(ctx, userID, level)
	if err != nil {
		if personalLeadUnavailable(ctx, d, err) {
			// `if (cached === 'unavailable') return [];`: no lead, nothing computed or written.
			return []int{}, nil
		}
		return nil, err
	}
	if hit {
		return ids, nil
	}
	if req.PersonalLeadNoCompute {
		return nil, fallback.New(ReasonPersonalHotLead)
	}

	type outcome struct {
		ids []int
		err error
	}
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	started := time.Now()
	done := make(chan outcome, 1)
	go func() {
		ids, err := computePersonalLead(cctx, p.Sources, userID, level)
		done <- outcome{ids, err}
	}()
	budget := time.NewTimer(personalLeadBudget)
	defer budget.Stop()
	var out outcome
	select {
	case out = <-done:
	case <-budget.C:
		d.observePersonalLeadCompute("timeout", time.Since(started))
		// A timeout is cached briefly, as Node caches it: the slow viewer's next page 1 is not
		// recomputed at once, and their page 2 hides nothing.
		cancel()
		p.Cache.WriteLead(ctx, userID, level, []int{}, personalLeadTimeoutTTL)
		return []int{}, nil
	case <-ctx.Done():
		d.observePersonalLeadCompute("canceled", time.Since(started))
		return nil, ctx.Err()
	}
	took := time.Since(started)
	switch {
	case errors.Is(out.err, errNoPersonalLeadCandidates):
		d.observePersonalLeadCompute("no-candidates", took)
	case out.err != nil:
		d.observePersonalLeadCompute("failed", took)
	default:
		d.observePersonalLeadCompute("computed", took)
	}
	if errors.Is(out.err, errNoPersonalLeadCandidates) {
		// `if (result === 'failed' || result === 'no-candidates') return [];`: no lead, no write.
		return []int{}, nil
	}
	if out.err != nil && d.Config.ServePersonalLeadFailed && ctx.Err() == nil {
		// computePersonalLead threw (a database error): `.catch(…) => 'failed'`, then `return [];` before
		// the write.
		if fallback.Reason(out.err) == "" {
			d.observePersonalLead("compute-failed")
			return []int{}, nil
		}
	}
	if out.err != nil {
		if fallback.Reason(out.err) != "" {
			return nil, out.err
		}
		return nil, fallback.Wrap(ReasonPersonalLeadFailed, out.err)
	}
	p.Cache.WriteLead(ctx, userID, level, out.ids, personalLeadTTL)
	return out.ids, nil
}

// computePersonalLead is Node's computePersonalLead: the candidates first, then the viewer's stake,
// follows and hidden preferences together, then pickPersonalLead, with `now` read once.
func computePersonalLead(ctx context.Context, src PersonalLeadSources, userID, level int) ([]int, error) {
	candidates, err := src.Candidates(ctx)
	if err != nil {
		return nil, err
	}
	now := clock.Now().UnixMilli()
	var (
		stake   []PersonalLeadStake
		follows []PersonalLeadFollow
		hidden  PersonalLeadHidden
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) { stake, err = src.Stake(gctx, userID); return err })
	g.Go(func() (err error) {
		follows, err = src.Follows(gctx, userID, now-personalLeadFollowMaxAge.Milliseconds())
		return err
	})
	g.Go(func() (err error) { hidden, err = src.Hidden(gctx, userID); return err })
	if err := g.Wait(); err != nil {
		return nil, err
	}
	return pickPersonalLead(userID, level, stake, follows, hidden, candidates, now, personalLeadK), nil
}

// leadDecay is Node's leadDecay: 0.5^(age / half-life), linear between half-lives, from + − × ÷ and
// exact halvings only, so it is bit-identical to V8 (math.Pow is not guaranteed to match Math.pow in
// the last bit). The float64 conversions keep the compiler from fusing a multiply-add.
func leadDecay(ageMs int64) float64 {
	a := float64(max(ageMs, 0)) / float64(personalLeadHalfLife.Milliseconds())
	n := math.Floor(a)
	w := float64(1 - float64(a-n)/2)
	for i := 0.0; i < n && w > 0; i++ {
		w /= 2
	}
	return w
}

// pickPersonalLead is Node's pickPersonalLead (its doc has the rules), returning its `ids`. Each arm's
// sort is stable over the candidate list's order, as V8's Array.prototype.sort.
func pickPersonalLead(viewerID, browsingLevel int, stake []PersonalLeadStake, follows []PersonalLeadFollow,
	hidden PersonalLeadHidden, candidates []PersonalLeadCandidate, now int64, k int) []int {
	touchedAt := map[int]int64{}
	modelWeight := map[int]float64{}
	creatorWeight := map[int]float64{}
	muted := map[int]bool{}
	for _, f := range follows {
		if age := now - f.FollowedMs; age < personalLeadFollowMaxAge.Milliseconds() {
			creatorWeight[f.UserID] = max(creatorWeight[f.UserID], leadDecay(age))
		}
	}
	for _, s := range stake {
		if s.Muted {
			muted[s.ModelID] = true
			continue
		}
		// Math.max(touchedAt.get(modelId) ?? 0, toMs(touchedAt)).
		touchedAt[s.ModelID] = max(touchedAt[s.ModelID], s.TouchedMs)
		w := 1.0
		if !s.Notify {
			w = leadDecay(now - s.TouchedMs)
		}
		modelWeight[s.ModelID] = max(modelWeight[s.ModelID], w)
		creatorWeight[s.UserID] = max(creatorWeight[s.UserID], w)
	}
	delete(creatorWeight, viewerID)
	hiddenModels := map[int]bool{}
	for _, id := range hidden.ModelIDs {
		hiddenModels[id] = true
	}
	hiddenUsers := map[int]bool{}
	for _, id := range hidden.UserIDs {
		hiddenUsers[id] = true
	}
	visible := func(c PersonalLeadCandidate) bool {
		// Flags.intersects: JS `&` on int32s.
		return c.UserID != viewerID && !muted[c.ModelID] && !hiddenModels[c.ModelID] && !hiddenUsers[c.UserID] &&
			int32(c.VersionNsfwLevel)&int32(browsingLevel) != 0 //nolint:gosec // G115: JS's ToInt32, deliberately
	}
	type scored struct {
		c     PersonalLeadCandidate
		score float64
	}
	byScore := func(list []scored) {
		sort.SliceStable(list, func(i, j int) bool { return list[i].score > list[j].score })
	}
	score := func(c PersonalLeadCandidate, w float64) scored {
		return scored{c, float64(max(c.HotScore, 0) * w)}
	}

	var stakeArm, creatorPool []scored
	for _, c := range candidates {
		touched, staked := touchedAt[c.ModelID]
		if staked && c.VersionPublishedMs > touched && visible(c) {
			stakeArm = append(stakeArm, score(c, modelWeight[c.ModelID]))
		}
		if cw, ok := creatorWeight[c.UserID]; !staked && ok && visible(c) {
			creatorPool = append(creatorPool, score(c, cw))
		}
	}
	byScore(stakeArm)
	byScore(creatorPool)
	used := map[int]bool{}
	ids := make([]int, 0, k)
	for _, s := range stakeArm {
		if len(ids) == k {
			return ids
		}
		ids = append(ids, s.c.ModelID)
	}
	for _, s := range creatorPool {
		if used[s.c.UserID] {
			continue
		}
		used[s.c.UserID] = true
		if len(ids) == k {
			return ids
		}
		ids = append(ids, s.c.ModelID)
	}
	return ids
}

// FirstPageLead implements PersonalLeadCache.
func (p *PackedPersonalLeads) FirstPageLead(ctx context.Context, userID, browsingLevel int) ([]int, bool, error) {
	if p == nil || p.Redis == nil {
		return nil, false, fallback.New(ReasonPersonalLeadReadFailed)
	}
	raw, err := p.Redis.Get(ctx, PersonalLeadCacheKey(p.Prefix, userID, browsingLevel)).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, leadReadError{fallback.Wrap(ReasonPersonalLeadReadFailed, err)}
	}
	if len(raw) == 0 {
		return nil, false, fallback.New(ReasonPersonalLeadUndecodable)
	}
	v, err := hydrate.Unpack(raw)
	if err != nil {
		return nil, false, fallback.New(ReasonPersonalLeadUndecodable)
	}
	if _, ok := v.([]any); !ok {
		return nil, false, nil // not `Array.isArray(cached)`: page 1 computes
	}
	ids, err := parsePersonalLead(raw)
	if err != nil {
		return nil, false, err
	}
	return ids, true, nil
}

// WriteLead implements PersonalLeadCache: `redis.packed.set(key, ids, { EX })`, msgpackr's bytes for
// the list, overwriting. Detached from the request's cancellation and bounded by
// personalLeadWriteTimeout; a failure is dropped, as writeBestEffort drops it.
func (p *PackedPersonalLeads) WriteLead(ctx context.Context, userID, browsingLevel int, ids []int, ttl time.Duration) {
	if p == nil || p.Redis == nil {
		return
	}
	list := make([]any, len(ids))
	for i, id := range ids {
		list[i] = id
	}
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), personalLeadWriteTimeout)
	defer cancel()
	key := PersonalLeadCacheKey(p.Prefix, userID, browsingLevel)
	_, _ = p.Redis.Pipelined(wctx, func(pipe redis.Pipeliner) error {
		pipe.Set(wctx, key, jspack.Pack(list), ttl)
		return nil
	})
}

// PersonalLeadStore is computePersonalLead's reads (PersonalLeadSources): the candidate list and the
// hidden-preferences hash from the cache Redis, the stake and the recent follows from the replica.
// Read-only: it never refreshes the candidate list nor fills a hidden-preferences field (a stale list or
// a missing field hands the page back).
type PersonalLeadStore struct {
	Redis  redis.UniversalClient
	Prefix string
	DB     Querier
	// ServeCandidatesMiss is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CANDIDATES_MISS: answer the candidate list
	// as getPersonalLeadCandidates does instead of handing the page back. A stale entry is served (and
	// kept per process), a missing or unreadable one is no lead with nothing written
	// (errNoPersonalLeadCandidates). Off, each is ReasonPersonalLeadCandidates.
	ServeCandidatesMiss bool
	// ServeHiddenMiss is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS: read only the four fields the
	// lead reads (hidden models, hidden / blocked / blocked-by users), each as getAllHiddenForUsersCached
	// reads it: the hash's field, or, absent or null, the source query (the replica for the hidden
	// models and users, Primary for the two block lists, as Node's BlockedUsers / BlockedByUsers read
	// dbWrite); a hash that cannot be read reads all four from source. Nothing is written back. Off,
	// any of the eight filled fields missing is ReasonPersonalLeadHidden.
	ServeHiddenMiss bool
	// Primary is the primary database, for the block lists' fill (nil: such a miss is still
	// ReasonPersonalLeadHidden).
	Primary Querier
	// Observe, when set, counts each PersonalLeadMissCases case this store answered.
	Observe func(miss string)

	mu sync.Mutex
	l1 []PersonalLeadCandidate
	at time.Time
}

// Candidates implements PersonalLeadSources: getPersonalLeadCandidates. The per-process copy is
// served for personalLeadCandidatesL1 after it was read (Node's candidatesL1); otherwise the entry is
// read, and only a fresh one (cachedAt within personalLeadCandidatesFresh) is served and kept. A
// missing, stale, unreadable or misshapen entry is ReasonPersonalLeadCandidates; with
// ServeCandidatesMiss a stale one is served and kept, a missing or unreadable one is
// errNoPersonalLeadCandidates, and only a misshapen one hands back.
func (s *PersonalLeadStore) Candidates(ctx context.Context) ([]PersonalLeadCandidate, error) {
	s.mu.Lock()
	if s.l1 != nil && time.Since(s.at) < personalLeadCandidatesL1 {
		data := s.l1
		s.mu.Unlock()
		return data, nil
	}
	s.mu.Unlock()
	if s.Redis == nil {
		return nil, fallback.Safef(ReasonPersonalLeadCandidates, "unconfigured")
	}
	raw, err := s.Redis.Get(ctx, s.Prefix+PersonalLeadCandidatesKey).Bytes()
	if errors.Is(err, redis.Nil) {
		if s.ServeCandidatesMiss {
			// `return entry?.data ?? null` for no entry: no lead.
			s.observe("candidates-missing")
			return nil, errNoPersonalLeadCandidates
		}
		return nil, fallback.Safef(ReasonPersonalLeadCandidates, "missing")
	}
	if err != nil {
		if s.ServeCandidatesMiss && ctx.Err() == nil {
			// clusterCacheGuard.readOr's 'unavailable': null, no lead.
			s.observe("candidates-unavailable")
			return nil, errNoPersonalLeadCandidates
		}
		return nil, fallback.Wrap(ReasonPersonalLeadCandidates, err)
	}
	data, cachedAt, ok := parsePersonalLeadCandidates(raw)
	if !ok {
		return nil, fallback.Safef(ReasonPersonalLeadCandidates, "shape")
	}
	// `Date.now() - entry.cachedAt > PERSONAL_LEAD_CANDIDATES_FRESH_MS`.
	if float64(clock.Now().UnixMilli())-cachedAt > float64(personalLeadCandidatesFresh.Milliseconds()) {
		if !s.ServeCandidatesMiss {
			return nil, fallback.Safef(ReasonPersonalLeadCandidates, "stale")
		}
		// Node serves a stale entry (and keeps it per process) while its refresh runs; the refresh is
		// the model-feed-cache-writers job's here.
		s.observe("candidates-stale")
	}
	s.mu.Lock()
	s.l1, s.at = data, time.Now()
	s.mu.Unlock()
	return data, nil
}

// parsePersonalLeadCandidates reads the candidate entry `{ data, cachedAt }` as Node's write leaves
// it: data a list of `{ modelId, userId, hotScore, versionPublishedAt, versionNsfwLevel }`, ids and
// the level integers, hotScore a number or null, versionPublishedAt a Date or null, cachedAt a finite
// number. Anything else is not ok.
func parsePersonalLeadCandidates(raw []byte) ([]PersonalLeadCandidate, float64, bool) {
	v, err := jspack.Decode(raw)
	if err != nil {
		return nil, 0, false
	}
	entry, ok := v.(jspack.Obj)
	if !ok {
		return nil, 0, false
	}
	at, _ := entry.Get("cachedAt")
	cachedAt, ok := at.(float64)
	if !ok || math.IsNaN(cachedAt) || math.IsInf(cachedAt, 0) {
		return nil, 0, false
	}
	d, _ := entry.Get("data")
	list, ok := d.([]any)
	if !ok {
		return nil, 0, false
	}
	out := make([]PersonalLeadCandidate, 0, len(list))
	for _, e := range list {
		row, ok := e.(jspack.Obj)
		if !ok {
			return nil, 0, false
		}
		var c PersonalLeadCandidate
		if c.ModelID, ok = objInt(row, "modelId"); !ok {
			return nil, 0, false
		}
		if c.UserID, ok = objInt(row, "userId"); !ok {
			return nil, 0, false
		}
		if c.VersionNsfwLevel, ok = objInt(row, "versionNsfwLevel"); !ok {
			return nil, 0, false
		}
		switch h, _ := row.Get("hotScore"); t := h.(type) {
		case nil:
		case float64:
			if math.IsNaN(t) {
				return nil, 0, false
			}
			c.HotScore = t
		default:
			return nil, 0, false
		}
		switch p, _ := row.Get("versionPublishedAt"); t := p.(type) {
		case nil:
		case time.Time:
			c.VersionPublishedMs = t.UnixMilli()
		default:
			return nil, 0, false
		}
		out = append(out, c)
	}
	return out, cachedAt, true
}

// objInt is member k of o as an int4 integer.
func objInt(o jspack.Obj, k string) (int, bool) {
	v, _ := o.Get(k)
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
		return 0, false
	}
	return int(f), true
}

// listModelStake's statements (packages/civitai-db-queries/src/model.db.ts), as Kysely compiles them,
// on the replica (kyselyRead). The engagement type is written as a literal (Kysely binds it): the
// column is an enum this service does not register.
const (
	sqlLeadLikes = `select "rr"."modelId", "m"."userId", "rr"."createdAt" as "touchedAt" from "ResourceReview" as "rr" ` +
		`inner join "Model" as "m" on "m"."id" = "rr"."modelId" where "rr"."userId" = $1 and "rr"."recommended" = $2 ` +
		`and "rr"."exclude" = $3 and "rr"."tosViolation" = $4 limit $5`
	sqlLeadFavorites = `select "e"."modelId", "m"."userId", "e"."createdAt" as "touchedAt" from "ModelEngagement" as "e" ` +
		`inner join "Model" as "m" on "m"."id" = "e"."modelId" where "e"."userId" = $1 and "e"."type" = 'Favorite' limit $2`
	sqlLeadNotifies = `select "e"."modelId", "m"."userId", "e"."createdAt" as "touchedAt" from "ModelEngagement" as "e" ` +
		`inner join "Model" as "m" on "m"."id" = "e"."modelId" where "e"."userId" = $1 and "e"."type" = 'Notify' ` +
		`order by "e"."createdAt" desc limit $2`
	sqlLeadMutes = `select "e"."modelId", "m"."userId", "e"."createdAt" as "touchedAt" from "ModelEngagement" as "e" ` +
		`inner join "Model" as "m" on "m"."id" = "e"."modelId" where "e"."userId" = $1 and "e"."type" = 'Mute'`
)

// Stake implements PersonalLeadSources: listModelStake's four reads, together, likes first, then the
// Favorite, Notify and Mute engagements (`[...likes, ...favorites, ...notifies, ...mutes]`).
func (s *PersonalLeadStore) Stake(ctx context.Context, userID int) ([]PersonalLeadStake, error) {
	if s.DB == nil {
		return nil, errors.New("personal lead: no database")
	}
	stmts := []struct {
		sql    string
		args   []any
		muted  bool
		notify bool
	}{
		{sqlLeadLikes, []any{userID, true, false, false, personalLeadStakeLimit}, false, false},
		{sqlLeadFavorites, []any{userID, personalLeadStakeLimit}, false, false},
		{sqlLeadNotifies, []any{userID, personalLeadStakeLimit}, false, true},
		{sqlLeadMutes, []any{userID}, true, false},
	}
	parts := make([][]PersonalLeadStake, len(stmts))
	g, gctx := errgroup.WithContext(ctx)
	for i, st := range stmts {
		g.Go(func() error {
			rows, err := s.DB.Query(gctx, st.sql, st.args...)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var (
					modelID, owner int32
					touched        time.Time
				)
				if err := rows.Scan(&modelID, &owner, &touched); err != nil {
					return err
				}
				parts[i] = append(parts[i], PersonalLeadStake{ModelID: int(modelID), UserID: int(owner),
					TouchedMs: touched.UnixMilli(), Muted: st.muted, Notify: st.notify})
			}
			return rows.Err()
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	var out []PersonalLeadStake
	for _, p := range parts {
		out = append(out, p...)
	}
	return out, nil
}

// sqlLeadFollows is listRecentFollows (packages/civitai-db-queries/src/model.db.ts).
const sqlLeadFollows = `select "targetUserId" as "userId", "createdAt" as "followedAt" from "UserEngagement" ` +
	`where "userId" = $1 and "type" = 'Follow' and "createdAt" > $2 order by "createdAt" desc limit $3`

// Follows implements PersonalLeadSources: listRecentFollows on the replica, bounded by
// personalLeadFollowsBudget. Past the budget it answers no follows ("follows-timeout"), as Node does.
func (s *PersonalLeadStore) Follows(ctx context.Context, userID int, sinceMs int64) ([]PersonalLeadFollow, error) {
	if s.DB == nil {
		return nil, errors.New("personal lead: no database")
	}
	fctx, cancel := context.WithTimeout(ctx, personalLeadFollowsBudget)
	defer cancel()
	out, err := s.queryFollows(fctx, userID, sinceMs)
	if err != nil && ctx.Err() == nil && errors.Is(fctx.Err(), context.DeadlineExceeded) {
		s.observe("follows-timeout")
		return nil, nil
	}
	return out, err
}

func (s *PersonalLeadStore) queryFollows(ctx context.Context, userID int, sinceMs int64) ([]PersonalLeadFollow, error) {
	rows, err := s.DB.Query(ctx, sqlLeadFollows, userID, time.UnixMilli(sinceMs), personalLeadFollowsLimit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PersonalLeadFollow
	for rows.Next() {
		var (
			target   int32
			followed time.Time
		)
		if err := rows.Scan(&target, &followed); err != nil {
			return nil, err
		}
		out = append(out, PersonalLeadFollow{UserID: int(target), FollowedMs: followed.UnixMilli()})
	}
	return out, rows.Err()
}

// The hidden-preferences hash's fields getAllHiddenForUsersCached resolves (createUserCache keys,
// src/server/services/user-preferences.service.ts). Every one Node fills from the database when it is
// absent, so an absent one hands the page back; the four the lead reads are decoded.
const (
	hiddenFieldModels    = "hidden-models-3"
	hiddenFieldUsers     = "hidden-users-5"
	hiddenFieldBlocked   = "blocked-users-2"
	hiddenFieldBlockedBy = "blocked-by-users-2"
)

var hiddenFieldsFilled = []string{"hidden-tags-4", "hidden-images-3", hiddenFieldModels, "hidden-model3ds-1",
	hiddenFieldUsers, hiddenFieldBlocked, hiddenFieldBlockedBy, "hidden-images-implicit"}

// Hidden implements PersonalLeadSources: one HGETALL of `packed:user:<id>:hidden-prefs`, as
// getAllHiddenForUsersCached reads it. A failed read (Node then reads every field from the database),
// an absent or null field (Node fills it) or a read field that is not the list Node writes is
// ReasonPersonalLeadHidden; with ServeHiddenMiss only the four fields the lead reads are read, each
// filled from its source query as Node fills it (hiddenFilled).
func (s *PersonalLeadStore) Hidden(ctx context.Context, userID int) (PersonalLeadHidden, error) {
	if s.Redis == nil {
		return PersonalLeadHidden{}, fallback.Safef(ReasonPersonalLeadHidden, "unconfigured")
	}
	fields, err := s.Redis.HGetAll(ctx, s.Prefix+"packed:user:"+strconv.Itoa(userID)+":hidden-prefs").Result()
	if s.ServeHiddenMiss && (err == nil || ctx.Err() == nil) {
		if err != nil {
			fields = nil // UNREADABLE_HASH: every field from source, nothing written
		}
		return s.hiddenFilled(ctx, userID, fields)
	}
	if err != nil {
		return PersonalLeadHidden{}, fallback.Wrap(ReasonPersonalLeadHidden, err)
	}
	for _, f := range hiddenFieldsFilled {
		raw, ok := fields[f]
		if !ok || raw == "" {
			return PersonalLeadHidden{}, fallback.Safef(ReasonPersonalLeadHidden, "miss")
		}
		if v, err := hydrate.Unpack([]byte(raw)); err != nil || v == nil {
			return PersonalLeadHidden{}, fallback.Safef(ReasonPersonalLeadHidden, "miss")
		}
	}
	var out PersonalLeadHidden
	models, ok := decodeIDList([]byte(fields[hiddenFieldModels]))
	if !ok {
		return PersonalLeadHidden{}, fallback.Safef(ReasonPersonalLeadHidden, "shape")
	}
	out.ModelIDs = models
	for _, f := range []string{hiddenFieldUsers, hiddenFieldBlocked, hiddenFieldBlockedBy} {
		ids, ok := decodeUserList([]byte(fields[f]))
		if !ok {
			return PersonalLeadHidden{}, fallback.Safef(ReasonPersonalLeadHidden, "shape")
		}
		out.UserIDs = append(out.UserIDs, ids...)
	}
	return out, nil
}

// decodeIDList decodes a field holding a list of integer ids (HiddenModels' `modelId[]`).
func decodeIDList(b []byte) ([]int, bool) {
	v, err := hydrate.Unpack(b)
	if err != nil {
		return nil, false
	}
	if ints, ok := v.([]int); ok {
		return ints, true
	}
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]int, 0, len(list))
	for _, e := range list {
		id, ok := hydrate.Int(e)
		if !ok {
			return nil, false
		}
		out = append(out, id)
	}
	return out, true
}

// inLeadOrder is getModelsFeed's `leadItems.sort((a, b) => leadIds.indexOf(a.id) - leadIds.indexOf(b.id))`:
// the lead page's items (in the query's Hot order) in the lead's own order (stake arm first).
func inLeadOrder(items []any, lead []int) []any {
	rank := make(map[int64]int, len(lead))
	for i, id := range lead {
		if _, ok := rank[int64(id)]; !ok {
			rank[int64(id)] = i
		}
	}
	at := func(it any) int {
		o, _ := it.(superjson.Object)
		v, _ := o.Get("id")
		id, _ := v.(int64)
		if r, ok := rank[id]; ok {
			return r
		}
		return -1 // indexOf's miss (never: the page holds only lead ids)
	}
	out := append([]any(nil), items...)
	sort.SliceStable(out, func(i, j int) bool { return at(out[i]) < at(out[j]) })
	return out
}

// without is ids minus every id in drop, in ids' order.
func without(ids, drop []int) []int {
	if len(drop) == 0 {
		return ids
	}
	skip := make(map[int]bool, len(drop))
	for _, id := range drop {
		skip[id] = true
	}
	var out []int
	for _, id := range ids {
		if !skip[id] {
			out = append(out, id)
		}
	}
	return out
}

// The hidden-preferences fills (user-preferences.service.ts): HiddenModels and HiddenUsers read the
// replica (dbRead), BlockedUsers and BlockedByUsers the primary (dbWrite: a refill inside the replica
// lag would miss a fresh block). Only the ids are read here; the user JOIN is kept, as it decides which
// engagements count.
const (
	sqlLeadHiddenModels = `SELECT "modelId" FROM "ModelEngagement" WHERE "userId" = $1 AND "type" = 'Hide'::"ModelEngagementType"`
	sqlLeadHiddenUsers  = `SELECT ue."targetUserId" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."targetUserId" ` +
		`WHERE ue."userId" = $1 AND ue.type = 'Hide'::"UserEngagementType"`
	sqlLeadBlockedUsers = `SELECT ue."targetUserId" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."targetUserId" ` +
		`WHERE ue."userId" = $1 AND ue.type = 'Block'::"UserEngagementType"`
	sqlLeadBlockedBy = `SELECT ue."userId" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."userId" ` +
		`WHERE ue."targetUserId" = $1 AND ue.type = 'Block'::"UserEngagementType"`
)

// hiddenFilled is Hidden with ServeHiddenMiss: each of the four fields the lead reads from fields (the
// hash; nil when it could not be read), or, absent or null there, from its source query. A field the
// hash holds in a shape Node does not write is still ReasonPersonalLeadHidden, as is a block-list miss
// with no Primary.
func (s *PersonalLeadStore) hiddenFilled(ctx context.Context, userID int, fields map[string]string) (PersonalLeadHidden, error) {
	type part struct {
		field string
		users bool
		db    Querier
		sql   string
	}
	parts := []part{
		{hiddenFieldModels, false, s.DB, sqlLeadHiddenModels},
		{hiddenFieldUsers, true, s.DB, sqlLeadHiddenUsers},
		{hiddenFieldBlocked, true, s.Primary, sqlLeadBlockedUsers},
		{hiddenFieldBlockedBy, true, s.Primary, sqlLeadBlockedBy},
	}
	ids := make([][]int, len(parts))
	miss := make([]bool, len(parts))
	// Every field decided before any query starts: a hand-back leaves no query running.
	for i, p := range parts {
		raw, ok := fields[p.field]
		if ok && raw != "" {
			if v, err := hydrate.Unpack([]byte(raw)); err == nil && v != nil {
				var list []int
				if p.users {
					list, ok = decodeUserList([]byte(raw))
				} else {
					list, ok = decodeIDList([]byte(raw))
				}
				if !ok {
					return PersonalLeadHidden{}, fallback.Safef(ReasonPersonalLeadHidden, "shape")
				}
				ids[i] = list
				continue
			}
		}
		if p.db == nil {
			return PersonalLeadHidden{}, fallback.Safef(ReasonPersonalLeadHidden, "miss")
		}
		miss[i] = true
	}
	filled := false
	g, gctx := errgroup.WithContext(ctx)
	for i, p := range parts {
		if !miss[i] {
			continue
		}
		filled = true
		g.Go(func() error {
			list, err := queryIDs(gctx, p.db, p.sql, userID)
			ids[i] = list
			return err
		})
	}
	if err := g.Wait(); err != nil {
		return PersonalLeadHidden{}, err
	}
	if filled {
		s.observe("hidden-filled")
	}
	out := PersonalLeadHidden{ModelIDs: ids[0]}
	for _, l := range ids[1:] {
		out.UserIDs = append(out.UserIDs, l...)
	}
	return out, nil
}

// queryIDs runs a one-column integer query for userID.
func queryIDs(ctx context.Context, db Querier, sql string, userID int) ([]int, error) {
	rows, err := db.Query(ctx, sql, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []int{}
	for rows.Next() {
		var id int32
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, int(id))
	}
	return out, rows.Err()
}
