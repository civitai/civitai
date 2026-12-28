// Package searchkey holds a search backend key and, while the backend's keys are rotated, the key
// that replaces it (the Node app's src/server/meilisearch/search-key-pair.ts).
//
// Meilisearch derives every key's value from its master key, so rotating the master changes every
// key value at once (the uids stay). To rotate with no downtime a client holds both values and uses
// whichever the backend accepts. A Pair starts on the current key; a request refused with
// `invalid_api_key` is resent once with the other key, and when the backend accepts that one the
// pair switches to it. The switch holds for the process and goes back the same way, so a rollback
// heals itself too. With no next key nothing changes: Key is the current key and nothing is resent.
package searchkey

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"sync/atomic"
)

// InvalidAPIKeyCode is Meilisearch's error code for a key it does not know.
const InvalidAPIKeyCode = "invalid_api_key"

// IsInvalidAPIKey reports whether a response (status, body) says the key it carried is not one the
// backend knows: a 401 or 403 whose body's `code` is InvalidAPIKeyCode.
func IsInvalidAPIKey(status int, body []byte) bool {
	if status != http.StatusUnauthorized && status != http.StatusForbidden {
		return false
	}
	var refusal struct {
		Code string `json:"code"`
	}
	return json.Unmarshal(body, &refusal) == nil && refusal.Code == InvalidAPIKeyCode
}

// Pair is a key and its optional next value. Safe for concurrent use.
type Pair struct {
	name    string
	current string
	next    string
	useNext atomic.Bool
	log     *slog.Logger
}

// New returns the pair named name (logged on a switch, never a key value) for current and next
// ("" = no next key). log nil = slog.Default().
func New(name, current, next string, log *slog.Logger) *Pair {
	if log == nil {
		log = slog.Default()
	}
	return &Pair{name: name, current: current, next: next, log: log}
}

// Rotating reports whether there are two keys to choose from.
func (p *Pair) Rotating() bool {
	return p.current != "" && p.next != "" && p.current != p.next
}

// Key is the key to send now.
func (p *Pair) Key() string {
	if p.Rotating() && p.useNext.Load() {
		return p.next
	}
	return p.current
}

// Active is the active slot's name: "current" or "next".
func (p *Pair) Active() string {
	if p.Rotating() && p.useNext.Load() {
		return "next"
	}
	return "current"
}

// Send calls send with Key and returns its answer. When the backend refuses that key as unknown
// (retryKey), it calls send once more with the other key, reports that answer to the pair (resent)
// and returns it. An error from either call is returned as it is, with no resend after it.
func (p *Pair) Send(send func(key string) (status int, body []byte, err error)) (int, []byte, error) {
	key := p.Key()
	status, body, err := send(key)
	if err != nil {
		return 0, nil, err
	}
	retry, ok := p.retryKey(key, status, body)
	if !ok {
		return status, body, nil
	}
	if status, body, err = send(retry); err != nil {
		return 0, nil, err
	}
	p.resent(retry, status, body)
	return status, body, nil
}

// retryKey is the key to resend a request with, once, after it was sent with used and answered
// (status, body), and whether there is one: only an `invalid_api_key` refusal of one of the pair's
// keys is resent.
func (p *Pair) retryKey(used string, status int, body []byte) (string, bool) {
	if !p.Rotating() || !IsInvalidAPIKey(status, body) {
		return "", false
	}
	switch used {
	case p.current:
		return p.next, true
	case p.next:
		return p.current, true
	}
	return "", false
}

// resent takes the answer (status, body) to a request resent with key (from retryKey); a resend that
// got no response is not reported. A 2xx, or a 4xx other than `invalid_api_key`, says the backend
// knows the key, and the pair switches to it. A 5xx says nothing about the key. Both refused means
// the refusal was not about which key (a key that lacks the permission is refused with the same
// code), so the pair stays as it is.
func (p *Pair) resent(key string, status int, body []byte) {
	if !p.Rotating() || status >= http.StatusInternalServerError || IsInvalidAPIKey(status, body) {
		return
	}
	switch key {
	case p.next:
		p.switchTo(true)
	case p.current:
		p.switchTo(false)
	}
}

func (p *Pair) switchTo(next bool) {
	if !p.useNext.CompareAndSwap(!next, next) {
		return
	}
	active := "current"
	if next {
		active = "next"
	}
	// The slot only, never a key value.
	p.log.Info("search key switched", "pair", p.name, "active", active)
}
