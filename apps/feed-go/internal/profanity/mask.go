package profanity

import "context"

// Masking: the server's profanity mask on user rich text (src/server/services/profanity-mask.service.ts
// maskProfanityInHtml). Placeholder so the golden tests compile: the port lands in the next commit.

// Clean is SimpleProfanityFilter.clean(text). Not yet ported: every text is unproven.
func (f *Filter) Clean(text string) (string, error) { return "", ErrUnproven }

// MaskOutsideMarkup is maskProfanityOutsideMarkup(html, filter). Not yet ported.
func (f *Filter) MaskOutsideMarkup(html string) (string, error) { return "", ErrUnproven }

// MaskHTML is maskHtml(html, filter). Not yet ported.
func (f *Filter) MaskHTML(html string) (*string, error) { return nil, ErrUnproven }

// Masking is the filter maskProfanityInHtml masks with now. Not yet ported.
func (c *Checker) Masking(ctx context.Context) (f *Filter, off bool, reason string) {
	return nil, false, ReasonUnconfigured
}

// MaskReason is the unproven reason for a Clean / MaskHTML error. Not yet ported.
func MaskReason(err error) string { return ReasonText }
