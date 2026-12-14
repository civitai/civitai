package feed

import (
	"encoding/json"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
)

func TestOwnerVisibleNeedsReview(t *testing.T) {
	s := func(v string) *string { return &v }
	for _, c := range []struct {
		in   *string
		want any
	}{
		{nil, nil},
		{s("appeal"), "appeal"},
		{s("csam"), "review"},
		{s("minor"), "review"},
		{s("poi"), "review"},
		{s("review"), "review"},
		{s(""), "review"},
		{s("Appeal"), "review"},
	} {
		if got := ownerVisibleNeedsReview(c.in); got != c.want {
			t.Errorf("ownerVisibleNeedsReview(%v) = %#v, want %#v", c.in, got, c.want)
		}
	}
}

func TestOwnerVisibleBlockedFor(t *testing.T) {
	s := func(v string) *string { return &v }
	for _, c := range []struct {
		in   *string
		want any
	}{
		{nil, nil},
		{s("AiNotVerified"), "AiNotVerified"},
		{s("moderated"), nil},
		{s("TOS"), nil},
		{s("CSAM"), nil},
		{s("AiNotVerified,TOS"), nil},
		{s("aiNotVerified"), nil},
		{s(""), nil},
	} {
		if got := ownerVisibleBlockedFor(c.in); got != c.want {
			t.Errorf("ownerVisibleBlockedFor(%v) = %#v, want %#v", c.in, got, c.want)
		}
	}
}

func TestStripServerOwnedMetadata(t *testing.T) {
	for _, c := range []struct {
		name, in string
		want     *string // nil: withheld
	}{
		{"no server-owned key: as returned", `{"width": 512, "height": 768}`, ptr(`{"width": 512, "height": 768}`)},
		{"every key server-owned", `{"ruleId": 7, "judgeRating": 3}`, ptr(`{}`)},
		{"provenance only among others", `{"a": [1, {"b": 2}], "blockUploadedAppId": "x", "z": null}`,
			ptr(`{"a":[1,{"b":2}],"z":null}`)},
		{"grace breadcrumbs", `{"accountDeletionPriorBlockedFor": null, "accountDeletionPriorNeedsReview": "poi", ` +
			`"accountDeletionPriorNsfwLevel": 4, "accountDeletionPriorNsfwLevelLocked": true, "keep": 1}`, ptr(`{"keep":1}`)},
		{"app keys", `{"blockGenerationSourceAppId": "g", "blockSharedUploadAppId": "s", "keep": "k"}`, ptr(`{"keep":"k"}`)},
		{"a nested key of that name is not stripped", `{"x": {"ruleId": 1}, "ruleReason": "r"}`, ptr(`{"x":{"ruleId":1}}`)},
		{"an html character in a kept key is not escaped", `{"a<b": 1, "ruleId": 2}`, ptr(`{"a<b":1}`)},
		{"empty object", `{}`, ptr(`{}`)},
		{"array", `[{"ruleId": 1}]`, ptr(`[{"ruleId": 1}]`)},
		{"string", `"ruleId"`, ptr(`"ruleId"`)},
		{"null", `null`, ptr(`null`)},
		{"undecodable object", `{"ruleId": `, nil},
	} {
		got := stripServerOwnedMetadata(json.RawMessage(c.in))
		switch {
		case c.want == nil && got != nil:
			t.Errorf("%s: got %s, want withheld (nil)", c.name, got)
		case c.want != nil && string(got) != *c.want:
			t.Errorf("%s: got %s, want %s", c.name, got, *c.want)
		}
	}
	if got := stripServerOwnedMetadata(nil); got != nil {
		t.Errorf("nil metadata: got %s, want nil", got)
	}
}

func ptr(s string) *string { return &s }

// The key set and the review values are Node's. Read from the TypeScript the Node app runs, so a key
// added there (BLOCK_PROVENANCE_METADATA_KEYS says a new one is added with its writer) turns this red
// until serverOwnedMetadataKeys has it too.
func TestServerOwnedMetadataKeysMatchNode(t *testing.T) {
	const root = "../../../../"
	files := []string{
		"src/shared/utils/block-provenance-metadata.ts",
		"packages/civitai-shared/src/feedback-capture.ts",
		"packages/civitai-shared/src/account-deletion-grace.ts",
		"packages/civitai-shared/src/song-csam-hold.ts",
		"packages/civitai-shared/src/kept-hide-marker.ts",
	}
	consts := map[string]string{}
	arrays := map[string]string{}
	constRe := regexp.MustCompile(`(?m)^(?:export )?const (\w+)\s*=\s*'([^']*)'`)
	arrayRe := regexp.MustCompile(`(?ms)^(?:export )?const (\w+)\s*=\s*\[(.*?)\]`)
	for _, f := range files {
		b, err := os.ReadFile(root + f) //nolint:gosec // G304: a fixed list of this repo's source files
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range constRe.FindAllStringSubmatch(string(b), -1) {
			consts[m[1]] = m[2]
		}
		for _, m := range arrayRe.FindAllStringSubmatch(string(b), -1) {
			arrays[m[1]] = m[2]
		}
	}
	var resolve func(name string, depth int) []string
	resolve = func(name string, depth int) []string {
		body, ok := arrays[name]
		if !ok || depth > 3 {
			t.Fatalf("array %s not found in %v", name, files)
		}
		var out []string
		for _, el := range strings.Split(body, ",") {
			el = strings.TrimSpace(el)
			switch {
			case el == "":
			case strings.HasPrefix(el, "'") && strings.HasSuffix(el, "'"):
				out = append(out, strings.Trim(el, "'"))
			case strings.HasPrefix(el, "..."):
				out = append(out, resolve(strings.TrimPrefix(el, "..."), depth+1)...)
			default:
				v, ok := consts[el]
				if !ok {
					t.Fatalf("element %q of %s is neither a string, a spread nor a known constant", el, name)
				}
				out = append(out, v)
			}
		}
		return out
	}
	node := append(resolve("BLOCK_PROVENANCE_METADATA_KEYS", 0), resolve("OTHER_SERVER_OWNED_IMAGE_METADATA_KEYS", 0)...)
	sort.Strings(node)
	goKeys := make([]string, 0, len(serverOwnedMetadataKeys))
	for k := range serverOwnedMetadataKeys {
		goKeys = append(goKeys, k)
	}
	sort.Strings(goKeys)
	if !reflect.DeepEqual(node, goKeys) {
		t.Errorf("server-owned metadata keys:\n node %v\n go   %v", node, goKeys)
	}

	b, err := os.ReadFile(root + "src/shared/utils/image-blocked.ts")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	if !strings.Contains(src, "export const OWNER_VISIBLE_REVIEW = '"+ownerVisibleReview+"';") {
		t.Errorf("OWNER_VISIBLE_REVIEW is no longer %q", ownerVisibleReview)
	}
	if !strings.Contains(src, "return needsReview === 'appeal' ? needsReview : OWNER_VISIBLE_REVIEW;") {
		t.Error("ownerVisibleNeedsReview no longer keeps only 'appeal'")
	}
	for _, pin := range []string{
		"export const OWNER_MEDIA_EXEMPT_BLOCKS: readonly string[] = [BlockedReason.AiNotVerified];",
		"return blockedFor != null && OWNER_MEDIA_EXEMPT_BLOCKS.includes(blockedFor);",
		"return isOwnerExemptBlock(blockedFor) ? blockedFor : null;",
	} {
		if !strings.Contains(src, pin) {
			t.Errorf("image-blocked.ts no longer reads %q", pin)
		}
	}
	enums, err := os.ReadFile(root + "src/server/common/enums.ts")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(enums), "AiNotVerified = 'AiNotVerified',") {
		t.Error("BlockedReason.AiNotVerified is no longer 'AiNotVerified'")
	}
}
