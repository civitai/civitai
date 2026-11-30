package main

import (
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
)

// searchIndexStamper is the reader the site-search replay's churn check (FEED_GO_SEARCH_PARITY_FACET_COUNTS,
// SearchDeps.IndexStamps) reads each index's updatedAt with: nil while the switch is off or no backend is
// configured (query nil), else query itself.
func searchIndexStamper(sc config.SiteSearch, query *sitesearch.Client) (sitesearch.IndexStamper, error) {
	if !sc.ParityFacetCounts || query == nil {
		return nil, nil
	}
	return query, nil
}
