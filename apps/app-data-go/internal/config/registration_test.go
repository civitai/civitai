package config

import (
	"strings"
	"testing"
)

// THE REGISTRATION settings: off by default; on, both URLs, the service client, and a public URL
// written exactly as the registry adapter publishes it.

// registrationEnv is relayEnv with a service client and the registration on (shared reads off).
func registrationEnv() map[string]string {
	kv := relayEnv()
	kv["APP_DATA_SERVICE_CLIENT_ID"] = "svc-client-7a"
	kv["APP_DATA_SERVICE_CLIENT_SECRET"] = "SVC-ENV-SECRET-31f0" //nolint:gosec // G101: a synthetic test fixture, not a credential
	kv["APP_DATA_REGISTRATION_URL"] = "http://adapter.example.svc/registrations/v1"
	kv["APP_DATA_PUBLIC_URL"] = "https://data.example.test/data/v1"
	return kv
}

func TestTheRegistrationIsOffByDefault(t *testing.T) {
	c, err := loadWith(sharedEnv(), map[string]string{"APP_DATA_SERVICE_CLIENT_ID": "svc-client-7a", "APP_DATA_SERVICE_CLIENT_SECRET": "x"})
	if err != nil || c.Registration != nil {
		t.Fatalf("registration %+v, %v; want none", c.Registration, err)
	}
}

func TestTheRegistrationSettings(t *testing.T) {
	c, err := loadWith(registrationEnv(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.Registration == nil || *c.Registration != (Registration{URL: "http://adapter.example.svc/registrations/v1", PublicURL: "https://data.example.test/data/v1"}) {
		t.Fatalf("registration %+v", c.Registration)
	}
	// The service client is used by the registration, shared reads off: not "ignored".
	if w := c.Warnings(); len(w) != 0 {
		t.Fatalf("warnings %v; want none", w)
	}
	for _, ok := range []string{"https://apps.civitai.com/data/v1", "https://data.example.test/", "https://data.example.test:8443/a/v2/"} {
		if c, err := loadWith(registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": ok}); err != nil || c.Registration.PublicURL != ok {
			t.Errorf("%q: %v", ok, err)
		}
	}
}

func TestABadRegistrationFailsTheStart(t *testing.T) {
	without := func(k string) map[string]string {
		kv := registrationEnv()
		delete(kv, k)
		return kv
	}
	for _, c := range []struct {
		name  string
		base  map[string]string
		extra map[string]string
		want  string
	}{
		{"no public URL", without("APP_DATA_PUBLIC_URL"), nil, "APP_DATA_REGISTRATION_URL needs APP_DATA_PUBLIC_URL"},
		{"no registration URL", without("APP_DATA_REGISTRATION_URL"), nil, "APP_DATA_PUBLIC_URL is set without APP_DATA_REGISTRATION_URL"},
		{"no service client", without("APP_DATA_SERVICE_CLIENT_ID"), map[string]string{"APP_DATA_SERVICE_CLIENT_SECRET": ""}, "needs the service client"},
		{"plain http outside the cluster", registrationEnv(), map[string]string{"APP_DATA_REGISTRATION_URL": "http://adapter.example.test/registrations/v1"}, "APP_DATA_REGISTRATION_URL must be an https URL"},
		// Written otherwise than the adapter publishes it: refused, naming the form to write.
		{"upper-case host", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://Data.Example.test/data/v1"}, `"https://data.example.test/data/v1"`},
		{"no path", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://data.example.test"}, `"https://data.example.test/"`},
		{"the default port", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://data.example.test:443/data/v1"}, `"https://data.example.test/data/v1"`},
		{"upper-case scheme", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "HTTPS://data.example.test/data/v1"}, `"https://data.example.test/data/v1"`},
		// Not a URL the registry publishes, or one this does not reproduce.
		{"http", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "http://data.example.test/data/v1"}, "APP_DATA_PUBLIC_URL must be an https URL"},
		{"a query", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://data.example.test/data/v1?x=1"}, "APP_DATA_PUBLIC_URL must be an https URL"},
		{"an empty query", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://data.example.test/data/v1?"}, "APP_DATA_PUBLIC_URL must be an https URL"},
		{"credentials", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://u:p@data.example.test/data/v1"}, "APP_DATA_PUBLIC_URL must be an https URL"}, //nolint:gosec // G101: a synthetic test fixture, not a credential
		{"a space", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": " https://data.example.test/data/v1"}, "APP_DATA_PUBLIC_URL must be an https URL"},
		{"a dot segment", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://data.example.test/data/../v1"}, "APP_DATA_PUBLIC_URL must be an https URL"},
		{"an escape", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://data.example.test/%2e%2e/v1"}, "APP_DATA_PUBLIC_URL must be an https URL"},
		{"an IP literal", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "https://[::1]/v1"}, "APP_DATA_PUBLIC_URL must be an https URL"},
		{"relative", registrationEnv(), map[string]string{"APP_DATA_PUBLIC_URL": "/data/v1"}, "APP_DATA_PUBLIC_URL must be an https URL"},
	} {
		_, err := loadWith(c.base, c.extra)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v; want an error naming %q", c.name, err, c.want)
		}
		if err != nil && strings.Contains(err.Error(), "SECRET") {
			t.Errorf("🔴 %s: the error carries a secret: %v", c.name, err)
		}
	}
}
