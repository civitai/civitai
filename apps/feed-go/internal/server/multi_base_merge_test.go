package server

import (
	"context"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
)

type mergeFlag bool

func (f mergeFlag) On() bool { return bool(f) }

type mergeOutcomes struct {
	mu  sync.Mutex
	got []string
}

func (o *mergeOutcomes) observe(outcome, _ string, _ time.Duration) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.got = append(o.got, outcome)
}

// The official-pin fixture (Hot, two base models) served with model-feed-multi-base-merge on: the pin
// page (onlyModelIds) takes today's statement, the main page (excludeModelIds) shape 5, in a read-only
// transaction under SET LOCAL statement_timeout, unnamed, and the answer is the fixture's. Off, and
// with no transaction wired, nothing opens a transaction.
func TestGoldenMultiBaseMergePinFixture(t *testing.T) {
	fx := goldenLoad(t, filepath.Join(goldenDir, "model-getall", "hot-official-pin-signed-out.json"))
	run := func(flag bool, wireTx bool) (*goldenModelPG, []string) {
		t.Helper()
		env := goldenSetupModels(t, fx)
		db := env.server.Models.DB.(*goldenModelPG)
		if wireTx {
			env.server.Models.Tx = db.DB
		}
		env.server.Models.MultiBaseMerge = mergeFlag(flag)
		obs := &mergeOutcomes{}
		env.server.Models.ObserveMultiBaseMerge = obs.observe
		ctx := context.Background()
		r, err := SyntheticModelGetAllRequest(ctx, ShadowRequest{Input: fx.Request.Input, Headers: env.headers})
		if err != nil {
			t.Fatal(err)
		}
		c, err := env.server.computeModelGetAll(ctx, r)
		if err != nil {
			t.Fatalf("flag %v tx %v: %v (fallback reason %q)", flag, wireTx, err, fallback.Reason(err))
		}
		rep, err := shadow.Compare(c.payload, fx.Expect.Envelope)
		if err != nil {
			t.Fatal(err)
		}
		goldenReport(t, rep, c.payload)
		c.release()
		return db, obs.got
	}

	db, got := run(true, true)
	if want := []string{"skipped_input", "served"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("flag on: outcomes %v, want %v (the pin page today's, the main page shape 5)", got, want)
	}
	calls := db.TxCalls
	if len(calls) != 3 {
		t.Fatalf("flag on: %d statements in the transaction, want SET LOCAL, the page, COMMIT: %+v", len(calls), calls)
	}
	if calls[0].SQL != "SET LOCAL statement_timeout = '250ms'" {
		t.Errorf("first statement %q, want the 250ms SET LOCAL", calls[0].SQL)
	}
	if !strings.HasPrefix(calls[1].SQL, "/* modelfeed:shape5 */") || !calls[1].Unnamed || !calls[1].ReadOnly {
		t.Errorf("the page: shape 5 %v, unnamed %v, read-only %v; want all three", strings.HasPrefix(calls[1].SQL, "/* modelfeed:shape5 */"),
			calls[1].Unnamed, calls[1].ReadOnly)
	}
	if calls[2].SQL != "COMMIT" {
		t.Errorf("last statement %q, want COMMIT", calls[2].SQL)
	}
	for _, c := range db.Calls {
		if strings.Contains(c, `"cursorId"`) && strings.Contains(c, `mm."modelId" != ALL(`) && !strings.HasPrefix(c, "/* modelfeed:shape5 */") {
			t.Errorf("flag on: the main page also ran today's statement:\n%s", c)
		}
	}

	db, got = run(false, true)
	if want := []string{"skipped_flag_off", "skipped_flag_off"}; !reflect.DeepEqual(got, want) || len(db.TxCalls) != 0 {
		t.Fatalf("flag off: outcomes %v, %d transaction statements; want %v and none", got, len(db.TxCalls), want)
	}
	// No transaction is checked before the flag, so a release with the flag off still proves Tx is wired.
	db, got = run(true, false)
	if want := []string{"skipped_no_tx", "skipped_no_tx"}; !reflect.DeepEqual(got, want) || len(db.TxCalls) != 0 {
		t.Fatalf("no transaction: outcomes %v, %d transaction statements; want %v and none", got, len(db.TxCalls), want)
	}
}
