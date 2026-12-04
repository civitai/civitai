package apipolicy

import (
	"errors"
	"net/http"
	"testing"
)

func botHeaders(kv map[string]string) http.Header {
	h := http.Header{}
	for k, v := range kv {
		h.Set(k, v)
	}
	return h
}

// VerifiedBot answers every request the app's own resolveVerifiedBotHeader was run on when
// apipolicy.json was generated (verifiedBotCases), the crawler it named or none. A change to the app's
// decision regenerates those answers, so this fails until VerifiedBot is ported to match.
func TestVerifiedBotCases(t *testing.T) {
	cases := VerifiedBotCases()
	// Positive control: the cases hold both crawlers and a refusal, so a VerifiedBot that answered one
	// constant could not pass.
	named := map[string]int{}
	for _, c := range cases {
		if c.Bot == nil {
			named[""]++
		} else {
			named[*c.Bot]++
		}
	}
	if len(cases) < 20 || named["googlebot"] == 0 || named["bingbot"] == 0 || named[""] == 0 {
		t.Fatalf("verifiedBotCases: %d cases, by answer %v: want both crawlers and none", len(cases), named)
	}
	for _, c := range cases {
		want := ""
		if c.Bot != nil {
			want = *c.Bot
		}
		got, err := VerifiedBot(botHeaders(c.Headers))
		if err != nil || got != want {
			t.Errorf("VerifiedBot(%v) = %q, %v; the app answers %q", c.Headers, got, err, want)
		}
	}
}

// The decision on literal requests (the expected crawler pinned here, not read from the generated
// cases): both ends of a range and one past it, each family, the first-pattern rule, the address
// headers' precedence, and an incoming header the app's policy strips.
func TestVerifiedBot(t *testing.T) {
	const (
		google  = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
		bing    = "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)"
		browser = "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36"
	)
	for _, c := range []struct {
		name string
		h    map[string]string
		want string
	}{
		{"googlebot, first address of a /27", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "34.22.85.0"}, "googlebot"},
		{"googlebot, last address of the /27", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "34.22.85.31"}, "googlebot"},
		{"googlebot, one past the /27", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "34.22.85.32"}, ""},
		{"googlebot, an IPv6 /64", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "2001:4860:4801:10:ffff:ffff:ffff:fffe"}, "googlebot"},
		{"googlebot, outside the IPv6 /64", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "2001:4860:4801:11::"}, ""},
		{"googlebot, IPv4-mapped is IPv6", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "::ffff:34.22.85.1"}, ""},
		{"googlebot, an empty part reads as 0", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "34.22.85."}, "googlebot"},
		{"googlebot, three parts", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "34.22.85"}, ""},
		{"bingbot in its range", map[string]string{"User-Agent": bing, "Cf-Connecting-Ip": "157.55.39.200"}, "bingbot"},
		{"bingbot from a googlebot range", map[string]string{"User-Agent": bing, "Cf-Connecting-Ip": "34.22.85.1"}, ""},
		{"both patterns: googlebot decides, a bing address is none", map[string]string{"User-Agent": "Googlebot bingbot", "Cf-Connecting-Ip": "157.55.39.200"}, ""},
		{"x-forwarded-for's first entry without cf-connecting-ip", map[string]string{"User-Agent": google, "X-Forwarded-For": "34.22.85.1, 203.0.113.9"}, "googlebot"},
		{"cf-connecting-ip wins over x-forwarded-for", map[string]string{"User-Agent": google, "Cf-Connecting-Ip": "203.0.113.9", "X-Forwarded-For": "34.22.85.1"}, ""},
		{"no address", map[string]string{"User-Agent": google}, ""},
		{"a browser in a crawler range", map[string]string{"User-Agent": browser, "Cf-Connecting-Ip": "34.22.85.1"}, ""},
		{"a browser's spoofed header", map[string]string{"User-Agent": browser, "Cf-Connecting-Ip": "34.22.85.1", "X-Civitai-Verified-Bot": "googlebot"}, ""},
		{"no user agent", map[string]string{"Cf-Connecting-Ip": "34.22.85.1"}, ""},
	} {
		got, err := VerifiedBot(botHeaders(c.h))
		if err != nil || got != c.want {
			t.Errorf("%s: VerifiedBot = %q, %v, want %q", c.name, got, err, c.want)
		}
	}
	// A cf-connecting-ip sent empty is no address, and x-forwarded-for is then not read.
	h := http.Header{"User-Agent": {google}, "Cf-Connecting-Ip": {""}, "X-Forwarded-For": {"34.22.85.1"}}
	if got, err := VerifiedBot(h); err != nil || got != "" {
		t.Errorf("empty cf-connecting-ip: VerifiedBot = %q, %v, want none", got, err)
	}
	// Two cf-connecting-ip lines are read joined, as Node joins them: no address parses from that.
	h = http.Header{"User-Agent": {google}, "Cf-Connecting-Ip": {"34.22.85.1", "34.22.85.2"}}
	if got, err := VerifiedBot(h); err != nil || got != "" {
		t.Errorf("two cf-connecting-ip lines: VerifiedBot = %q, %v, want none", got, err)
	}
}

// A crawler request in a form JavaScript may read leniently is ErrUnreadable: the app decides it.
// The same address in canonical form is decided here (the control), so each case fails on the form
// alone.
func TestVerifiedBotUnreadable(t *testing.T) {
	const google = "Mozilla/5.0 (compatible; Googlebot/2.1)"
	for _, c := range []struct{ name, ua, ip string }{
		{"a hex IPv4 part", google, "0x22.22.85.1"},
		{"a signed IPv4 part", google, "+34.22.85.1"},
		{"a 0x IPv6 group", google, "0x2001:4860:4801:10::1"},
		{"a spaced IPv4 part", google, "34.22. 85.1"},
		{"a non-ASCII user agent", "Googlebot/2.1 é", "34.22.85.1"},
	} {
		h := http.Header{"User-Agent": {c.ua}, "Cf-Connecting-Ip": {c.ip}}
		if _, err := VerifiedBot(h); !errors.Is(err, ErrUnreadable) {
			t.Errorf("%s: err %v, want ErrUnreadable", c.name, err)
		}
	}
	if got, err := VerifiedBot(http.Header{"User-Agent": {google}, "Cf-Connecting-Ip": {"34.22.85.1"}}); err != nil || got != "googlebot" {
		t.Fatalf("control: VerifiedBot = %q, %v, want googlebot", got, err)
	}
	// A non-ASCII user agent that matches no pattern is no crawler (RE2's folding is the wider one).
	if got, err := VerifiedBot(http.Header{"User-Agent": {"Mozilla/5.0 é"}, "Cf-Connecting-Ip": {"34.22.85.1"}}); err != nil || got != "" {
		t.Errorf("non-ASCII browser: VerifiedBot = %q, %v, want none", got, err)
	}
}
