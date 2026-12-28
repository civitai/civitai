package homeblock

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// hostTable is testdata/golden/home-block/hosts.json: getRequestBoardDomainColor's answer for each
// host under one SERVER_DOMAIN_* config, written from the real function by gen-home-block.mjs.
type hostTable struct {
	Env   map[string]string `json:"env"`
	Hosts []struct {
		Host   string  `json:"host"`
		Domain *string `json:"domain"`
	} `json:"hosts"`
}

func loadHostTable(t *testing.T) hostTable {
	t.Helper()
	b, err := os.ReadFile("../../testdata/golden/home-block/hosts.json")
	if err != nil {
		t.Fatal(err)
	}
	var tab hostTable
	if err := json.Unmarshal(b, &tab); err != nil {
		t.Fatal(err)
	}
	return tab
}

// hostConfig is env read as config.Load reads SERVER_DOMAIN_<COLOR> and its _ALIASES (each color's
// hosts, the primary first; the primaries lowercased).
func hostConfig(env map[string]string) (browsing.HostColors, map[string]string) {
	hosts, primaries := browsing.HostColors{}, map[string]string{}
	for _, color := range []string{"green", "blue", "red"} {
		up := strings.ToUpper(color)
		var list []string
		if h := env["SERVER_DOMAIN_"+up]; h != "" {
			list = append(list, h)
			primaries[color] = strings.ToLower(h)
		}
		for _, a := range strings.Split(env["SERVER_DOMAIN_"+up+"_ALIASES"], ",") {
			if a = strings.TrimSpace(a); a != "" {
				list = append(list, a)
			}
		}
		hosts[color] = list
	}
	return hosts, primaries
}

// The domain is the one Node's middleware writes into the input for the same host (the real
// function's answers, hosts.json): green, red, or none, a blue alias resolving red as in production.
// A host with a port is handed back (`home-block-host-port`): Node compares the Host header with its
// port against the configured hosts (and has a localhost fallback for one), where this service's host
// match strips the port, so the two would not agree.
func TestDomainMatchesNode(t *testing.T) {
	tab := loadHostTable(t)
	hosts, primaries := hostConfig(tab.Env)
	seen := map[string]int{}
	for _, h := range tab.Hosts {
		want := ""
		if h.Domain != nil {
			want = *h.Domain
		}
		got, err := Domain(h.Host, hosts, primaries)
		if strings.Contains(h.Host, ":") {
			seen["port"]++
			if r := fallback.Reason(err); r != "home-block-host-port" {
				t.Errorf("%q: %q, %v; want the home-block-host-port hand-back", h.Host, got, err)
			}
			continue
		}
		if err != nil || got != want {
			t.Errorf("%q: %q, %v; want Node's %q", h.Host, got, err, want)
		}
		seen[want]++
	}
	// Positive controls: the table reaches every answer this route keys on.
	for _, k := range []string{"green", "red", "", "port"} {
		if seen[k] == 0 {
			t.Errorf("hosts.json has no host answered %q", k)
		}
	}
}
