package main

import (
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
)

// searchIndexStamper is the reader the site-search replay's churn check (FEED_GO_SEARCH_PARITY_FACET_COUNTS,
// SearchDeps.IndexStamps) reads each index's updatedAt with: nil while the switch is off or no backend is
// configured (query nil); a client of its own on the same host and transport, carrying
// FEED_GO_SEARCH_METADATA_API_KEY, when that is set; else query itself (the search calls' key, which a
// backend may refuse: result="forbidden").
func searchIndexStamper(sc config.SiteSearch, query *sitesearch.Client) (sitesearch.IndexStamper, error) {
	if !sc.ParityFacetCounts || query == nil {
		return nil, nil
	}
	if sc.MetadataAPIKey == "" {
		return query, nil
	}
	return sitesearch.NewClient(sc.Host, sc.MetadataAPIKey, sitesearch.ClientOptions{
		FastDecode: sc.FastDecode, AcceptBrotli: sc.AcceptBrotli, HTTP1: sc.HTTP1,
	})
}
