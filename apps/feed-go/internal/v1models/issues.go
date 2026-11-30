package v1models

import (
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// ErrSortRecentlyAdded is the `v1-models-sort` fallback of `sort=Recently Added` without a text query.
func ErrSortRecentlyAdded() error {
	return fallback.New("v1-models-sort")
}

// ErrUserNotFound is the `v1-models-username-miss` fallback of a username no database has a user for.
func ErrUserNotFound() error {
	return fallback.New("v1-models-username-miss")
}
