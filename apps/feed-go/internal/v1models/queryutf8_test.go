package v1models

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// FEED_GO_V1_MODELS_SERVE_QUERY_UTF8 (with FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING): escaped bytes that
// decode to invalid UTF-8 are read as Next's `req.query` (URLSearchParams) reads them, each maximal
// invalid subpart one U+FFFD (node 24's URLSearchParams, 2026-12-02), so `query=%E2%82x` searches
// "\uFFFDx" and a cursor holding such bytes is read as the app reads it. Off (QueryEncoding alone)
// each stays `v1-models-query-utf8`; QueryUTF8 without QueryEncoding changes nothing (the strict
// decoder's `v1-models-query-encoding`). Red before the change: every one fell back.
func TestQueryUTF8(t *testing.T) {
	on := ListPorts{QueryEncoding: true, QueryUTF8: true}
	for q, want := range map[string]string{
		"query=%E2%82x":                 "\uFFFDx",
		"query=%b8%a3%b4%ac":            "\uFFFD\uFFFD\uFFFD\uFFFD",
		"query=%ED%A0%80":               "\uFFFD\uFFFD\uFFFD",
		"query=%E2%82%":                 "\uFFFD%",
		"query=%F0%9F%98%80%F0&limit=2": "\U0001F600\uFFFD",
	} {
		in, err := ParseListWith(q, on)
		if err != nil || in.Text != want {
			t.Errorf("on %s: %+v %v, want text %+q", q, in, err, want)
		}
		if _, err := ParseListWith(q, ListPorts{QueryEncoding: true}); fallback.Reason(err) != "v1-models-query-utf8" {
			t.Errorf("off %s: %v, want v1-models-query-utf8", q, err)
		}
		if _, err := ParseListWith(q, ListPorts{QueryUTF8: true}); fallback.Reason(err) != "v1-models-query-encoding" {
			t.Errorf("QueryUTF8 alone %s: %v, want v1-models-query-encoding", q, err)
		}
	}
	// An unknown key holding such bytes is kept for nextPage, decoded.
	in, err := ParseListWith("limit=2&zz=%E2%82", on)
	if err != nil || len(in.Query) != 2 || in.Query[1].Key != "zz" || in.Query[1].Values[0] != "\uFFFD" {
		t.Errorf("unknown key: %+v %v, want zz read as U+FFFD", in, err)
	}
	// A raw byte outside ASCII is still handed back.
	if _, err := ParseListWith("query=\xff%E2%82", on); fallback.Reason(err) != "v1-models-query-utf8" {
		t.Errorf("raw byte: %v, want v1-models-query-utf8", err)
	}
}

// The deps carry the switch to every list read: Config.ServeQueryUTF8 is ListPorts.QueryUTF8, on a
// public request and a shadow sample alike.
func TestQueryUTF8Ports(t *testing.T) {
	d := &Deps{Config: Config{ServeQueryEncoding: true, ServeQueryUTF8: true}}
	for _, serving := range []bool{true, false} {
		in, err := d.ParseList("query=%E2%82x", serving)
		if err != nil || in.Text != "\uFFFDx" {
			t.Errorf("serving=%v: %+v %v, want text %+q", serving, in, err, "\uFFFDx")
		}
	}
	d.Config.ServeQueryUTF8 = false
	if _, err := d.ParseList("query=%E2%82x", true); fallback.Reason(err) != "v1-models-query-utf8" {
		t.Errorf("switch off: %v, want v1-models-query-utf8", err)
	}
}
