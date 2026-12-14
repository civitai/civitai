package modelfeed

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// A JSON null on a model.getAll input key (Ports.NullParity, FEED_GO_GETALL_NULL_PARITY). The app's
// schema (getAllModelsInputSchema, src/server/schema/model.schema.ts) refuses null on every key but
// allowCommercialUse, limit, rating, ids and modelVersionIds; this port used to read every null as an
// absent key, so it answered 200 (and `limit: null` 100 models, where the schema's
// `Number(null)` is limit 0) where the app answers 400. The expected answers are the app's own:
// testdata/golden/model-getall-zod/null.json (gen-getall-zod.mjs, the real schema and errorFormatter
// through @trpc/server's handler).

func loadNullGolden(t *testing.T) zodGolden {
	t.Helper()
	b, err := os.ReadFile("../../testdata/golden/model-getall-zod/null.json")
	if err != nil {
		t.Fatal(err)
	}
	var g zodGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Cases) < 55 {
		t.Fatalf("%d golden cases, want at least 55", len(g.Cases))
	}
	return g
}

// enumNullKeys are the keys whose null message names an enum's values: handed back, not answered.
var enumNullKeys = map[string]bool{
	"sort": true, "period": true, "periodMode": true, "types": true, "status": true, "checkpointType": true,
	"availability": true,
}

func TestNullParityAnswersTheAppsZodError(t *testing.T) {
	answered, handedBack, accepted := 0, 0, 0
	for _, c := range loadNullGolden(t).Cases {
		m, err := trpc.DecodeEnvelope([]byte(c.Input), trpc.DecodeOptions{})
		if err != nil {
			t.Fatalf("%s: decode: %v", c.Name, err)
		}
		in, perr := ParseWith(m, Ports{NullParity: true})
		a, ok := nodeanswer.From(perr)
		key := strings.TrimPrefix(c.Name, "null-")
		single := c.Status == 400 && strings.Count(c.Body, `\"path\": [\n      \"`) == 1
		switch {
		case c.Status == 200:
			if ok {
				t.Errorf("%s: the app accepts it; answered %v", c.Name, a)
			}
			switch key {
			case "limit":
				if perr != nil || in.Limit != 0 {
					t.Errorf("limit null: %+v, %v; want limit 0 (Number(null))", in, perr)
				}
			case "ids":
				if fallback.Reason(perr) != "input-ids" {
					t.Errorf("ids null: %v, want input-ids (its own port)", perr)
				}
			default:
				if perr != nil {
					t.Errorf("%s: %v, want parsed", c.Name, perr)
				}
			}
			accepted++
		case single && !enumNullKeys[key]:
			if !ok || a.Kind != nodeanswer.GetAllInputNull || fallback.Reason(perr) != "input-invalid" {
				t.Errorf("%s: %v (%q), want the input-invalid answer", c.Name, perr, fallback.Reason(perr))
				continue
			}
			for _, devalue := range []bool{false, true} {
				want := c.Body
				if devalue {
					want = c.DevalueBody
				}
				rec := httptest.NewRecorder()
				trpc.WriteAppError(rec, "model.getAll", &trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}, devalue)
				if rec.Code != 400 || rec.Body.String() != want {
					t.Errorf("%s (devalue %v): %d\n  %s\nwant 400\n  %s", c.Name, devalue, rec.Code, rec.Body.String(), want)
				}
			}
			answered++
		default:
			// Several issues, or an enum's message: the plain hand-back.
			if ok || fallback.Reason(perr) != "input-invalid" {
				t.Errorf("%s: %v (answer %v), want the plain input-invalid", c.Name, perr, ok)
			}
			handedBack++
		}
	}
	// answered: nulls the app's zod rejects (single-key, or beside other keys); handedBack: enum keys
	// and multi-issue inputs; accepted: keys whose schema takes null.
	if answered != 44 || handedBack != 9 || accepted != 5 {
		t.Fatalf("answered %d, handed back %d, accepted %d; want 44, 9, 5", answered, handedBack, accepted)
	}
}

// browsingLevel is the one key whose null the app rewrites before its schema reads it (the
// applyDomainFeature middleware's clampRequestBrowsingLevels), so it is handed back; so is a null
// beside a key ParseWith does not validate, or beside a page.
func TestNullParityHandsBackWhatItCannotDecide(t *testing.T) {
	for _, raw := range []string{
		`{"json":{"browsingLevel":null}}`,
		`{"json":{"tag":null,"rating":"x"}}`,
		`{"json":{"tag":null,"page":2}}`,
		`{"json":{"tag":null,"constructor":1}}`,
		`{"json":{"tag":null,"query":"x"}}`, // an unsupported key beside: its port is off
		`{"json":{"tag":null,"rating":null,"modelVersionIds":null}}`,
	} {
		_, err := parseWith(t, raw, Ports{NullParity: true, Page: true})
		if ok := exactAnswer(err); ok || err == nil {
			t.Errorf("%s: %v (answer %v), want a plain hand-back", raw, err, ok)
		}
	}
}

// Off: a null reads as an absent key, as before (limit 100, no tag).
func TestNullParityOffReadsNullAsAbsent(t *testing.T) {
	in, err := parseWith(t, `{"json":{"limit":null,"tag":null,"sort":null}}`, Ports{})
	if err != nil || in.Limit != 100 || len(in.Tags) != 0 || in.Sort != "Highest Rated" {
		t.Fatalf("off: %+v, %v", in, err)
	}
}
