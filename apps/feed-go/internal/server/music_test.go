package server

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
)

// canSeeSongs: a moderator always, anyone else only with the `music` flag; no reader or a failed read
// is off, as Node's static fallback (moderators only) answers when Flipt cannot.
func TestCanSeeSongs(t *testing.T) {
	user := &auth.SessionUser{ID: 4101}
	ctx := context.Background()
	for _, c := range []struct {
		name   string
		reader UserFlagReader
		user   *auth.SessionUser
		mod    bool
		want   bool
	}{
		{"moderator, no reader", nil, user, true, true},
		{"no reader", nil, user, false, false},
		{"flag on", &stubUserFlag{on: true}, user, false, true},
		{"flag off", &stubUserFlag{on: false}, user, false, false},
		{"read failed", &stubUserFlag{on: true, err: errors.New("down")}, user, false, false},
		{"signed out, flag on", &stubUserFlag{on: true}, nil, false, true},
		{"signed out, flag off", &stubUserFlag{on: false}, nil, false, false},
	} {
		s := &Server{Music: c.reader}
		if got := s.canSeeSongs(ctx, c.user, c.mod); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

// Signed out, the flag is read as Node's hasFeature reads it without a user: the `anonymous` entity and
// buildFliptContext() with no user and no host.
func TestCanSeeSongsSignedOutEntity(t *testing.T) {
	flag := &stubUserFlag{on: true}
	s := &Server{Music: flag, FliptDeploymentID: "dep-1"}
	if !s.canSeeSongs(context.Background(), nil, false) {
		t.Fatal("signed out with the flag on: want songs")
	}
	want := []stubFlagCall{{"anonymous", map[string]string{"isLoggedIn": "false", "deploymentId": "dep-1"}}}
	if got := flag.asked(); !reflect.DeepEqual(got, want) {
		t.Fatalf("flag reads %+v, want %+v", got, want)
	}
}
