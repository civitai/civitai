package feed

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The `/api/v1/images` filters behind their own switches (V1Ports.Tags / BaseModels / WithTags):
// imagesEndpointSchema (src/server/schema/images-endpoint.schema.ts) reads `tags` with
// commaDelimitedNumberArray() and `baseModels` with commaDelimitedEnumArray([...baseModels])
// (src/utils/zod-helpers.ts: `stringToArray` splits on `,` and trims each part, then `.map(Number)` /
// the enum), and `withTags` with booleanString().
func TestParseV1FilterPorts(t *testing.T) {
	all := V1Ports{Tags: true, BaseModels: true, WithTags: true}
	cases := []struct {
		query string
		ports V1Ports
		want  string // fallback reason, "" = parsed
	}{
		// Off, each shape keeps the reason it had before its port; one switch does not open another.
		{"tags=5", V1Ports{}, "v1-tags"},
		{"tags=5", V1Ports{BaseModels: true, WithTags: true}, "v1-tags"},
		{"baseModels=Pony", V1Ports{}, "v1-base-models"},
		{"baseModels=Pony", V1Ports{Tags: true, WithTags: true}, "v1-base-models"},
		{"withTags=true", V1Ports{}, "v1-with-tags"},
		{"withTags=true", V1Ports{Tags: true, BaseModels: true}, "v1-with-tags"},
		{"tags=5&baseModels=Pony", V1Ports{Tags: true}, "v1-base-models"},
		{"tags=5", V1Ports{Tags: true}, ""},
		{"baseModels=Pony", V1Ports{BaseModels: true}, ""},
		{"withTags=true", V1Ports{WithTags: true}, ""},
		// withTags=false is no shape at all, switch or not.
		{"withTags=0", V1Ports{}, ""},
		// Node reads `tags=` as [0] and `1.5` as 1.5, both taken by z.number(): not read alike here, so
		// they stay the shape's own fallback with the switch on.
		{"tags=", all, "v1-tags"},
		{"tags=1.5", all, "v1-tags"},
		{"tags=0", all, "v1-tags"},
		{"tags=-3", all, "v1-tags"},
		{"tags=0x10", all, "v1-tags"},
		{"tags=1,,2", all, "v1-tags"},
		{"tags=2147483648", all, "v1-tags"},
		{"tags=x", all, "v1-tags"}, // NaN: Node's 400
		{"tags=1&tags=2", all, "v1-input-duplicate"},
		// Not a base model name (an ecosystem key, another case, empty): the enum's 400, left to Node.
		{"baseModels=SDXL", all, "v1-base-models"},
		{"baseModels=sdxl%201.0", all, "v1-base-models"},
		{"baseModels=", all, "v1-base-models"},
		{"baseModels=Pony,", all, "v1-base-models"},
		{"baseModels=Pony&baseModels=SD%201.5", all, "v1-input-duplicate"},
		{"withTags=maybe", all, "v1-input-bool"},
		// A legacy-path request takes the filters too.
		{"ids=3&tags=5&baseModels=Pony&withTags=1", all, ""},
	}
	for _, c := range cases {
		_, err := ParseV1With(c.query, c.ports)
		if got := fallback.Reason(err); got != c.want || (c.want == "" && err != nil) {
			t.Errorf("%s %+v: reason %q (err %v), want %q", c.query, c.ports, got, err, c.want)
		}
	}
	// Each part trimmed, order and repeats kept (Node: ' 5 , 7,5' -> [5, 7, 5];
	// 'SDXL 1.0, Pony' -> ['SDXL 1.0', 'Pony']).
	in, err := ParseV1With("tags=%205%20,7,5&baseModels=SDXL%201.0,%20Pony,SDXL%201.0&withTags=yes", all)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(in.Tags, []int{5, 7, 5}) || !reflect.DeepEqual(in.BaseModels, []string{"SDXL 1.0", "Pony", "SDXL 1.0"}) || !in.WithTags {
		t.Fatalf("parsed tags %#v baseModels %#v withTags %v", in.Tags, in.BaseModels, in.WithTags)
	}
	in, _ = ParseV1With("withTags=off", all)
	if in.WithTags || in.Tags != nil || in.BaseModels != nil {
		t.Fatalf("absent filters: %+v", in)
	}
}

// blockedV1Tags is a blocked browsing tag list holding 5161 and 5351.
func blockedV1Tags() *BlockedTags {
	r := testkit.NewRedis()
	r.SetString(BlockedTagsKey, []byte(`[{"id":5161,"name":"blocked-a"},{"id":5351,"name":"blocked-b"}]`))
	return &BlockedTags{Cache: r}
}

// getImagesFromFeedServiceForRest (src/server/services/image.service.ts): enforceBlockedBrowsingTags
// strips the blocked ids from `tags` (src/server/services/blocked-browsing-tags.service.ts,
// stripBlockedTagIds in src/server/utils/blocked-browsing-tags.ts), the feed is asked with what is left
// and `baseModels` (feedServiceQuery, src/server/services/feed-shadow.service.ts: `tags` after the
// levels, `baseModels` after the POI exclusion), and the hydrate keeps both (`tags: input.tags`, and
// the dbQuery's `...data`).
func TestServeV1TagsAndBaseModels(t *testing.T) {
	f := newV1Fixture([]RawImage{
		row(10, 100, "image", "a-uuid", 1, ""),
		row(11, 101, "image", "b-uuid", 1, ""),
	})
	f.deps.Blocked = blockedV1Tags()
	f.deps.Ports = V1Ports{Tags: true, BaseModels: true}
	got, err := serveV1(t, f, "modelVersionId=9&limit=2&sort=Newest&tags=7,5161,9&baseModels=SDXL%201.0,Pony", nil)
	if err != nil {
		t.Fatal(err)
	}
	if q := f.feed.queries; len(q) != 1 || q[0] != "levels=1&tags=7%2C9&excludedTags=5&versionIds=9&excludeMinor=1&excludePoi=1&baseModels=SDXL+1.0%2CPony&sort=newest&limit=2" {
		t.Fatalf("feed queries = %v", q)
	}
	h := f.hq[0]
	if !reflect.DeepEqual(h.TagIDs, []int{7, 9}) || !reflect.DeepEqual(h.BaseModels, []string{"SDXL 1.0", "Pony"}) ||
		!reflect.DeepEqual(h.IDs, []int{11, 10}) || !reflect.DeepEqual(h.ExcludedTagIDs, []int{5}) {
		t.Fatalf("hydrate query = %+v", h)
	}
	// nextPage keeps the request's own `tags` and `baseModels` as sent (QS.stringify of req.query).
	if !strings.HasSuffix(got, `"metadata":{"nextCursor":"feed:1700000000000:10","nextPage":"https://civitai.example/api/v1/images?modelVersionId=9&limit=2&sort=Newest&tags=7%2C5161%2C9&baseModels=SDXL%201.0%2CPony&cursor=feed%3A1700000000000%3A10"}}`) ||
		!strings.HasPrefix(got, `{"items":[{"id":11,`) {
		t.Fatalf("body = %s", got)
	}
	if !reflect.DeepEqual(f.trivial, []bool{false}) {
		t.Fatalf("trivial = %v", f.trivial)
	}
}

// A tag scope made only of blocked tags is getImagesFromFeedServiceForRest's own
// `{ items: [], nextCursor: undefined }` (prepareImageFeedRequest's `blocked`), before the feed and the
// username lookup, a feed cursor included: no 400, no feed call.
func TestServeV1AllTagsBlocked(t *testing.T) {
	f := newV1Fixture([]RawImage{row(11, 101, "image", "b-uuid", 1, "")})
	f.deps.Blocked = blockedV1Tags()
	f.deps.Ports = V1Ports{Tags: true}
	for _, q := range []string{"tags=5161,5351,5161", "tags=5161&cursor=feed%3A1%3A2", "tags=5351&username=nobody"} {
		got, err := serveV1(t, f, q, nil)
		if err != nil || got != `{"items":[],"metadata":{}}` {
			t.Fatalf("%s: body %s err %v", q, got, err)
		}
	}
	if len(f.feed.queries) != 0 || len(f.hq) != 0 || !reflect.DeepEqual(f.trivial, []bool{true, true, true}) {
		t.Fatalf("feed calls %v, hydrates %d, trivial %v", f.feed.queries, len(f.hq), f.trivial)
	}
	// Positive control: one unblocked tag left asks the feed.
	f.feed.ans = feedsvc.Answer{Status: 200, IDs: []int{11}}
	if _, err := serveV1(t, f, "tags=5161,4", nil); err != nil {
		t.Fatal(err)
	}
	if len(f.feed.queries) != 1 || !strings.HasPrefix(f.feed.queries[0], "levels=1&tags=4&") {
		t.Fatalf("feed queries = %v", f.feed.queries)
	}
	// The list unreadable: the request falls back rather than serving unstripped tags.
	f.deps.Blocked = &BlockedTags{Cache: testkit.NewRedis()}
	if _, err := serveV1(t, f, "tags=4", nil); fallback.Reason(err) != "blocked-tags-miss" {
		t.Fatalf("absent list: %v", err)
	}
	f.deps.Blocked = nil
	if _, err := serveV1(t, f, "tags=4", nil); fallback.Reason(err) != "blocked-tags-unconfigured" {
		t.Fatalf("no list reader: %v", err)
	}
	// Without `tags` the list is not needed.
	if _, err := serveV1(t, f, "", nil); err != nil {
		t.Fatalf("no tags, no reader: %v", err)
	}
}

// The legacy path (getAllImages itself): enforceBlockedBrowsingTags strips the tags inside
// getAllImagesUncaptured (src/server/services/image.service.ts), and a scope made only of blocked tags
// is its `{ nextCursor: undefined, items: [] }` before the query; what is left, and `baseModels`, are
// the query's own clauses.
func TestServeV1LegacyTagsAndBaseModels(t *testing.T) {
	f := newV1Fixture(nil)
	f.deps.Rows = func(_ context.Context, q ImagesQuery) ([]RawImage, error) {
		f.hq = append(f.hq, q)
		return []RawImage{legacyRow(11, 101, 11)}, nil
	}
	f.deps.Blocked = blockedV1Tags()
	f.deps.Ports = V1Ports{Tags: true, BaseModels: true}
	if _, err := serveV1(t, f, "ids=11,12&tags=5351,8&baseModels=Pony", nil); err != nil {
		t.Fatal(err)
	}
	if len(f.feed.queries) != 0 || len(f.hq) != 1 {
		t.Fatalf("feed calls %v, queries %d", f.feed.queries, len(f.hq))
	}
	if q := f.hq[0]; !reflect.DeepEqual(q.TagIDs, []int{8}) || !reflect.DeepEqual(q.BaseModels, []string{"Pony"}) || !reflect.DeepEqual(q.IDs, []int{11, 12}) {
		t.Fatalf("legacy query = %+v", q)
	}
	got, err := serveV1(t, f, "ids=11&tags=5351&page=2&limit=3", nil)
	if err != nil || got != `{"items":[],"metadata":{"currentPage":2,"pageSize":3}}` || len(f.hq) != 1 {
		t.Fatalf("all blocked: body %s err %v, queries %d", got, err, len(f.hq))
	}
}

// `withTags`: getAllImagesUncaptured reads the votable tags (include 'tags') and runImageSearch
// publishes `tags: withTags ? image.tags?.map((t) => ({ id: t.id, name: t.name })) ?? [] : undefined`
// (src/server/services/image-search.service.ts) after `modelVersionIds`.
func TestServeV1WithTags(t *testing.T) {
	f := newV1Fixture([]RawImage{
		row(10, 100, "video", "vid-uuid", 1, `{"width":640,"height":360,"duration":45}`),
		row(11, 101, "image", "img-uuid.png", 1, ""),
	})
	f.src.tags = map[int][]any{11: {
		superjson.Object{{Key: "upVotes", Val: int64(4)}, {Key: "imageId", Val: int64(11)}, {Key: "id", Val: int64(301)},
			{Key: "type", Val: "Label"}, {Key: "nsfwLevel", Val: int64(1)}, {Key: "name", Val: "portrait"}},
		superjson.Object{{Key: "imageId", Val: int64(11)}, {Key: "id", Val: int64(302)}, {Key: "name", Val: "outdoor"}, {Key: "vote", Val: int64(1)}},
		// A tag without a name: `t.name` is undefined, which JSON.stringify omits.
		superjson.Object{{Key: "imageId", Val: int64(11)}, {Key: "id", Val: int64(303)}, {Key: "name", Val: superjson.Undefined{}}},
	}}
	f.deps.Ports = V1Ports{WithTags: true}
	got, err := serveV1(t, f, "modelVersionId=9&limit=2&sort=Newest&withTags=true", nil)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"items":[` +
		`{"id":11,"url":"https://img.example/abc/img-uuid.png/original=true/img-uuid.jpeg","hash":"H","width":512,"height":768,` +
		`"nsfwLevel":"None","type":"image","nsfw":false,"browsingLevel":1,"createdAt":"2024-03-01T10:00:00.123Z","postId":101,` +
		`"thumbnail":null,"stats":{"cryCount":0,"laughCount":0,"likeCount":0,"dislikeCount":0,"heartCount":2,"commentCount":1},` +
		`"meta":null,"username":"alice","baseModel":"SDXL 1.0","modelVersionIds":[9],` +
		`"tags":[{"id":301,"name":"portrait"},{"id":302,"name":"outdoor"},{"id":303}]},` +
		`{"id":10,"url":"https://img.example/abc/vid-uuid/original=true/vid-uuid.mp4","hash":"H","width":512,"height":768,` +
		`"nsfwLevel":"None","type":"video","nsfw":false,"browsingLevel":1,"createdAt":"2024-03-01T10:00:00.123Z","postId":100,` +
		`"thumbnail":{"url":"https://img.example/abc/thumb-uuid/anim=false,optimized=true/thumb-uuid.jpeg","width":320,"height":180},` +
		`"stats":{"cryCount":0,"laughCount":0,"likeCount":3,"dislikeCount":0,"heartCount":0,"commentCount":0},` +
		`"meta":null,"username":"alice","baseModel":null,"modelVersionIds":[],"tags":[]}],` +
		`"metadata":{"nextCursor":"feed:1700000000000:10",` +
		`"nextPage":"https://civitai.example/api/v1/images?modelVersionId=9&limit=2&sort=Newest&withTags=true&cursor=feed%3A1700000000000%3A10"}}`
	if got != want {
		t.Fatalf("body:\n got %s\nwant %s", got, want)
	}
	// The tags are read only with withTags, and without it no image carries the key.
	got, err = serveV1(t, f, "modelVersionId=9&limit=2&sort=Newest", nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(got, `"tags"`) || !reflect.DeepEqual(f.src.tagsAsked, []bool{true, false}) {
		t.Fatalf("without withTags: tags asked %v, body %s", f.src.tagsAsked, got)
	}
	// The legacy path publishes them the same way.
	f.deps.Rows = func(_ context.Context, q ImagesQuery) ([]RawImage, error) {
		return []RawImage{legacyRow(11, 101, 11)}, nil
	}
	got, err = serveV1(t, f, "ids=11&withTags=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(got, `"modelVersionIds":[9],"tags":[{"id":301,"name":"portrait"},{"id":302,"name":"outdoor"},{"id":303}]}`) {
		t.Fatalf("legacy body = %s", got)
	}
}
