package main

import (
	"log/slog"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// newModelSearchClient is the models text search's client: SEARCH_HOST with SEARCH_API_KEY and its
// next value (SEARCH_API_KEY_NEXT), each call bounded by MEILI_CALL_TIMEOUT_MS. Key switches are logged
// to log.
func newModelSearchClient(mc config.V1Models, log *slog.Logger) (*v1models.MeiliClient, error) {
	cl, err := v1models.NewMeiliClient(mc.SearchHost, mc.SearchAPIKey, mc.SearchTimeout)
	if err != nil {
		return nil, err
	}
	cl.SetNextAPIKey(mc.SearchAPIKeyNext, log)
	return cl, nil
}

// newSiteSearchClient is the site search's backend client: NEXT_PUBLIC_SEARCH_HOST with the site
// search's key and its next value, over the configured transport switches. Key switches are logged to
// log.
func newSiteSearchClient(sc config.SiteSearch, log *slog.Logger) (*sitesearch.Client, error) {
	cl, err := sitesearch.NewClient(sc.Host, sc.APIKey, sitesearch.ClientOptions{
		FastDecode: sc.FastDecode, AcceptBrotli: sc.AcceptBrotli, HTTP1: sc.HTTP1,
	})
	if err != nil {
		return nil, err
	}
	cl.SetNextAPIKey(sc.APIKeyNext, log)
	return cl, nil
}
