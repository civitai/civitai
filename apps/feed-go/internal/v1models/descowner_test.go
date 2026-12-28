package v1models

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The owner view of a model description (FEED_GO_V1_MODELS_SERVE_DESCRIPTION_OWNER) against the
// corpus testdata/golden/description-owner.json, whose `served` texts are what Node serves the
// model's owner: src/server/__tests__/feed-go-description-owner.parity.test.ts runs
// servedModelDescriptions over the same rows and holds each to it. Every expectation here is the
// corpus's, never this package's output.

const descriptionOwnerCorpus = "../../testdata/golden/description-owner.json"

type ownerCorpus struct {
	Owner         int            `json:"owner"`
	Model         int            `json:"model"`
	BrowsingLevel int            `json:"browsingLevel"`
	RowDefaults   map[string]any `json:"rowDefaults"`
	Cases         []struct {
		Name       string           `json:"name"`
		Text       string           `json:"text"`
		Rows       []map[string]any `json:"rows"`
		Served     string           `json:"served"`
		HandedBack bool             `json:"handedBack"`
	} `json:"cases"`
}

func loadOwnerCorpus(t *testing.T) *ownerCorpus {
	t.Helper()
	raw, err := os.ReadFile(descriptionOwnerCorpus)
	if err != nil {
		t.Fatal(err)
	}
	var c ownerCorpus
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	// The corpus's own size: fewer read means the file or its shape moved.
	if len(c.Cases) < 8 || c.Owner == 0 || c.Model == 0 {
		t.Fatalf("corpus read %d cases (owner %d, model %d), want at least 8", len(c.Cases), c.Owner, c.Model)
	}
	return &c
}

// corpusRows are a case's rows over the corpus defaults, as the statement's driver hands them over
// (integers int64).
func (c *ownerCorpus) corpusRows(rows []map[string]any) []map[string]any {
	out := make([]map[string]any, len(rows))
	for i, r := range rows {
		m := map[string]any{}
		for _, src := range []map[string]any{c.RowDefaults, r} {
			for k, v := range src {
				if f, ok := v.(float64); ok {
					v = int64(f)
				}
				m[k] = v
			}
		}
		out[i] = m
	}
	return out
}

// withSwitch turns on the Config switch named name, when Config has it. Read by name so this file
// compiles where the switch does not exist yet: there the owner's page is handed back, which every
// case below then reports.
func withSwitch(c *Config, name string) {
	if f := reflect.ValueOf(c).Elem().FieldByName(name); f.IsValid() && f.Kind() == reflect.Bool {
		f.SetBool(true)
	}
}

// ownerDeps answers the description statement with rows, with the owner-view switch on.
func ownerDeps(rows []map[string]any) *Deps {
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ImageConnection" ic`, Rows: func([]any) (*testkit.Rows, error) {
		return toRows(descImageColumns, rows), nil
	}}}}
	d := &Deps{DB: db, DescriptionMediaRaw: func() bool { return false }}
	withSwitch(&d.Config, "ServeDescriptionOwner")
	return d
}

// Each corpus case, served to the model's owner: Node's text, or for a case not decided here the
// page's hand-back.
func TestDescriptionOwnerView(t *testing.T) {
	c := loadOwnerCorpus(t)
	for _, tc := range c.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			text := tc.Text
			item := &rawItem{row: ModelRow{ID: c.Model, UserID: c.Owner, Description: &text}}
			err := ownerDeps(c.corpusRows(tc.Rows)).filterDescriptions(context.Background(), []*rawItem{item}, c.Owner, c.BrowsingLevel)
			if tc.HandedBack {
				if !errors.Is(err, errDescriptionOwner) {
					t.Fatalf("err = %v (served %q), want the owner hand-back", err, *item.row.Description)
				}
				return
			}
			if err != nil {
				t.Fatalf("handed back: %v (reason %q)", err, fallback.Reason(err))
			}
			if got := *item.row.Description; got != tc.Served {
				t.Fatalf("served\n got  %s\n node %s", got, tc.Served)
			}
		})
	}
}

// A page holding the owner's model and another user's: the owner's gets the owner view, the other the
// reader filter, from one statement. The reader's half is TestDescriptionReaderFilter's case.
func TestDescriptionOwnerBesideAReader(t *testing.T) {
	c := loadOwnerCorpus(t)
	tc := c.Cases[0]
	if tc.Name != "keeps-all-but-withheld-from-author" || tc.HandedBack {
		t.Fatalf("corpus case 0 is %q", tc.Name)
	}
	ownText := tc.Text
	own := &rawItem{row: ModelRow{ID: c.Model, UserID: c.Owner, Description: &ownText}}
	readerText := `<img src="` + cdn(keptKey) + `" /><img src="` + cdn(pendingKey) + `" />`
	other := descItem(readerText)
	rows := c.corpusRows(tc.Rows)
	rows = append(rows, descImageRow(1, keptKey, "Scanned"), descImageRow(2, pendingKey, "Pending"))
	n := 0
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ImageConnection" ic`, Rows: func([]any) (*testkit.Rows, error) {
		n++
		return toRows(descImageColumns, rows), nil
	}}}}
	d := &Deps{DB: db, DescriptionMediaRaw: func() bool { return false }}
	withSwitch(&d.Config, "ServeDescriptionOwner")
	if err := d.filterDescriptions(context.Background(), []*rawItem{own, other}, c.Owner, allLevels); err != nil {
		t.Fatalf("handed back: %v", err)
	}
	if *own.row.Description != tc.Served {
		t.Errorf("owner's served\n got  %s\n node %s", *own.row.Description, tc.Served)
	}
	if want := `<img src="` + cdn(keptKey) + `" />`; *other.row.Description != want {
		t.Errorf("reader's served %q, want %q", *other.row.Description, want)
	}
	if n != 1 {
		t.Errorf("statements = %d, want 1", n)
	}
}

// Off (the default), the owner's page is still handed back, and a signed-out page still gets the
// reader filter: the switch changes only the owner's items.
func TestDescriptionOwnerSwitchOff(t *testing.T) {
	c := loadOwnerCorpus(t)
	tc := c.Cases[0]
	text := tc.Text
	item := &rawItem{row: ModelRow{ID: c.Model, UserID: c.Owner, Description: &text}}
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ImageConnection" ic`, Rows: func([]any) (*testkit.Rows, error) {
		return toRows(descImageColumns, c.corpusRows(tc.Rows)), nil
	}}}}
	d := &Deps{DB: db, DescriptionMediaRaw: func() bool { return false }}
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, c.Owner, allLevels); !errors.Is(err, errDescriptionOwner) {
		t.Fatalf("switch off: err = %v, want the owner hand-back", err)
	}
	// Signed out (viewer 0), the same text is a reader's: never the owner view.
	text = tc.Text
	withSwitch(&d.Config, "ServeDescriptionOwner")
	if err := d.filterDescriptions(context.Background(), []*rawItem{item}, 0, allLevels); err != nil {
		t.Fatal(err)
	}
	if *item.row.Description == tc.Served {
		t.Fatalf("a signed-out reader was served the owner view")
	}
}
