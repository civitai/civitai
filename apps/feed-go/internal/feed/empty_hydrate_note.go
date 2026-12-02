package feed

import "context"

// The empty-hydrate note: a feed page whose ids the replica hydrated none of is reported, once per
// page, to the hook WithEmptyHydrateNote set on the request's context (the server's low-rate log line
// of the request's filter keys), so the filter that drops every row can be named. Without a hook
// nothing happens.

type emptyHydrateNoteKey struct{}

// WithEmptyHydrateNote sets note as the hook an empty feed hydrate under ctx reports to: its context
// and the number of ids the feed listed.
func WithEmptyHydrateNote(ctx context.Context, note func(ctx context.Context, ids int)) context.Context {
	if note == nil {
		return ctx
	}
	return context.WithValue(ctx, emptyHydrateNoteKey{}, note)
}

// NoteEmptyHydrate reports an empty hydrate of ids feed ids to ctx's hook, if any.
func NoteEmptyHydrate(ctx context.Context, ids int) {
	if note, ok := ctx.Value(emptyHydrateNoteKey{}).(func(context.Context, int)); ok {
		note(ctx, ids)
	}
}
