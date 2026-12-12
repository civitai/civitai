package auth

import "errors"

// ScopedKey is an API key resolveBearer decided up to its user and then handed back
// (`bearer-scoped-key`): any key but a full-scope personal key, whose user getBearerTokenUser kept (not
// banned, not memorialized, not the moderation account, not a system account's write key). A tRPC
// procedure that decides such a key itself (enforceTokenScope, then credentialViews) reads it from the
// hand-back with ScopedKeyOf, so the key is never read twice.
type ScopedKey struct {
	// User is the key's session user (SessionUser.APIKey set).
	User *SessionUser
	// Scope is the key's token scope (readApiKeyScope).
	Scope int64
	// Uncacheable marks a key the app never caches (an OAuth client's key, an `Access` token), read
	// from the primary because the caller asked for it (ResolveOptions.Uncacheable). Its subject is
	// `oauth` when it has a clientId and its type may be `Access`: never isFullScopeUserKey.
	Uncacheable bool
	// OAuthClient marks an Uncacheable key whose row has a clientId: getSessionFromBearerToken gives it
	// the `oauth` subject, so the app's enforceTokenScope writes the external-OAuth scope-usage audit row
	// for every call it admits (src/server/services/oauth/enforce-token-scope.ts), which this service
	// does not write. False for every other key.
	OAuthClient bool
	// ClientID is the OAuth client's id when OAuthClient is set (the `oauth` subject's id, the audit
	// row's `oauth_client_id`); "" otherwise.
	ClientID string
}

// scopedKeyError is the `bearer-scoped-key` hand-back carrying the key it decided. Unwrap is the
// fallback, so fallback.Reason and every caller that does not ask for the key read it as before.
type scopedKeyError struct {
	error
	key ScopedKey
}

func (e scopedKeyError) Unwrap() error { return e.error }

// ScopedKeyOf reports the key a `bearer-scoped-key` hand-back carries. False for any other error, and
// for one a caller re-wrapped with fallback.Wrap (the request is then handed back as before).
func ScopedKeyOf(err error) (ScopedKey, bool) {
	var e scopedKeyError
	if !errors.As(err, &e) {
		return ScopedKey{}, false
	}
	return e.key, true
}
