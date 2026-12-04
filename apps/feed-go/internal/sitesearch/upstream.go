package sitesearch

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/klauspost/compress/gzip"
	"go.opentelemetry.io/otel/attribute"

	"github.com/civitai/civitai/apps/feed-go/internal/searchkey"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
)

// Timeout is SITE_SEARCH_TIMEOUT_MS: the bound Node puts on each search call.
const Timeout = 5 * time.Second

// maxUpstreamBody caps the bytes read from a search response. A page is about 1 MB; past this the
// request falls back rather than hold more.
const maxUpstreamBody = 32 << 20

// Response is a search backend's answer: its status and body bytes.
type Response struct {
	Status int
	Body   []byte
}

// Upstream answers one search call: a POST of body to path (`/multi-search`,
// `/indexes/<uid>/search`, `/indexes/<uid>/facet-search`). The shadow answers it from the response
// Node recorded for the same request (Recorded); the public route from the search backend (Client).
type Upstream interface {
	Post(ctx context.Context, path string, body []byte) (*Response, error)
}

// Client is postToSearch's backend: NEXT_PUBLIC_SEARCH_HOST with SEARCH_TOKEN_API_KEY (else
// SEARCH_API_KEY) as its bearer key, each call bounded by Timeout. Unlike the model search's client
// (v1models.MeiliClient) Node puts no circuit or limiter on this backend, and neither is one here: the
// serve slots bound the calls in flight.
type Client struct {
	host string
	// keys is the bearer key, with its next value while the backend's keys are rotated
	// (SetNextAPIKey).
	keys *searchkey.Pair
	http *http.Client
	// acceptEncoding is the Accept-Encoding this client asks and decodes itself ("": net/http asks
	// `gzip` and decodes it).
	acceptEncoding string
}

// ClientOptions are the call's transport switches (DESIGN.md §18.9), each off by default. All off, the
// call is the one this client has always made: HTTP/2 where the backend offers it, `gzip` asked and
// decoded by net/http. None changes the bytes a call reads: each decodes to the body the backend sent.
type ClientOptions struct {
	// FastDecode is FEED_GO_SEARCH_FAST_DECODE: `gzip` asked as before, decoded here by
	// github.com/klauspost/compress/gzip instead of net/http's compress/gzip.
	FastDecode bool
	// AcceptBrotli is FEED_GO_SEARCH_ACCEPT_BR: `br, gzip` asked (the Node app's fetch asks
	// `br, gzip, deflate`), either decoded here (gzip as with FastDecode).
	AcceptBrotli bool
	// HTTP1 is FEED_GO_SEARCH_HTTP1: HTTP/1.1 only, a connection per call in flight, as the Node app's
	// fetch (undici) calls the backend. Off, the calls share one HTTP/2 connection where the backend
	// offers it.
	HTTP1 bool
}

// Accept-Encoding values the client asks when it decodes the body itself.
const (
	acceptGzip       = "gzip"
	acceptBrotliGzip = "br, gzip"
)

// NewClient returns the client for host and apiKey ("" = no Authorization header, as Node sends none).
func NewClient(host, apiKey string, opts ClientOptions) (*Client, error) {
	return newClient(host, apiKey, opts, http.DefaultTransport.(*http.Transport).Clone())
}

// newClient is NewClient over tr, a transport of the client's own (a test's trusts its server).
func newClient(host, apiKey string, opts ClientOptions, tr *http.Transport) (*Client, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		return nil, errors.New("sitesearch: no search host")
	}
	tr.MaxIdleConnsPerHost = 16
	c := &Client{host: host, keys: searchkey.New("site-search", apiKey, "", nil)}
	switch {
	case opts.AcceptBrotli:
		c.acceptEncoding = acceptBrotliGzip
	case opts.FastDecode:
		c.acceptEncoding = acceptGzip
	}
	if c.acceptEncoding != "" {
		// Asked by the request itself, so net/http neither adds `gzip` nor decodes the body.
		tr.DisableCompression = true
	}
	if opts.HTTP1 {
		var p http.Protocols
		p.SetHTTP1(true)
		tr.Protocols = &p
		tr.ForceAttemptHTTP2 = false
		// A cloned transport's TLS config can already offer `h2` by ALPN (net/http adds it when it sets
		// up HTTP/2, and Clone copies it): offered, a server that picks it answers HTTP/2 frames to an
		// HTTP/1.1 request. Offer HTTP/1.1 alone.
		if tr.TLSClientConfig == nil {
			tr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		} else {
			tr.TLSClientConfig = tr.TLSClientConfig.Clone()
		}
		tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
	}
	c.http = &http.Client{Transport: tr, Timeout: Timeout}
	return c, nil
}

// SetNextAPIKey sets the value the client's key takes once the backend's master key is rotated ("" =
// none). Set, a call the backend refuses with `invalid_api_key` is resent once with the other key, and
// the client keeps the key the backend accepts (searchkey.Pair), logging each switch to log. Call it
// before the client is used.
func (c *Client) SetNextAPIKey(next string, log *slog.Logger) {
	c.keys = searchkey.New("site-search", c.keys.Key(), next, log)
}

// Upstream span attributes (the `search upstream` phase).
var (
	attrStatus      = attribute.Key("http.response.status_code")
	attrProtocol    = attribute.Key("feed_go.upstream.protocol")
	attrEncoding    = attribute.Key("feed_go.upstream.encoding")
	attrDecodedHere = attribute.Key("feed_go.upstream.decoded_here")
	attrWireBytes   = attribute.Key("feed_go.upstream.wire_bytes")
	attrConnReused  = attribute.Key("feed_go.upstream.conn_reused")
	attrTTFB        = attribute.Key("feed_go.upstream.ttfb_ms")
	attrTLS         = attribute.Key("feed_go.upstream.tls_handshake_ms")
)

// Post is postToSearch's call: `${host}${path}`, the JSON body, the bearer key. On a sampled request it
// is the `search upstream` phase (the time to the first response byte, the connection's reuse, the
// protocol and encoding on its span), with the body's transfer and decode its `search read body` child.
func (c *Client) Post(ctx context.Context, path string, body []byte) (*Response, error) {
	key := c.keys.Key()
	res, err := c.post(ctx, path, body, key)
	if err != nil {
		return nil, err
	}
	if retry, ok := c.keys.RetryKey(key, res.Status, res.Body); ok {
		if res, err = c.post(ctx, path, body, retry); err != nil {
			return nil, err
		}
		c.keys.Resent(retry, res.Status, res.Body)
	}
	return res, nil
}

// post is one call of Post's, with apiKey as its bearer key.
func (c *Client) post(ctx context.Context, path string, body []byte, apiKey string) (*Response, error) {
	ctx, phase := tracing.StartPhase(ctx, tracing.PhaseSearchUpstream)
	defer phase.End()
	var ct *callTrace
	if phase.Recording() {
		ct = &callTrace{start: time.Now()}
		ctx = httptrace.WithClientTrace(ctx, ct.clientTrace())
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, c.host+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	hr.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		hr.Header.Set("Authorization", "Bearer "+apiKey)
	}
	if c.acceptEncoding != "" {
		hr.Header.Set("Accept-Encoding", c.acceptEncoding)
	}
	res, err := c.http.Do(hr) //nolint:gosec // G704: the configured search host, not a request-derived URL
	if err != nil {
		return nil, err
	}
	defer func() { _ = res.Body.Close() }()
	if phase.Recording() {
		phase.Set(attrStatus.Int(res.StatusCode), attrProtocol.String(res.Proto), attrDecodedHere.Bool(c.acceptEncoding != ""),
			attrEncoding.String(responseEncoding(res)))
		phase.Set(ct.attrs()...)
	}
	raw, err := c.readBody(ctx, res)
	if err != nil {
		return nil, err
	}
	phase.SetInt(tracing.AttrResponseBytes, len(raw))
	return &Response{Status: res.StatusCode, Body: raw}, nil
}

// IndexStamper reads a search index's last-update instant (the serve-side parity replay's churn
// check, FEED_GO_SEARCH_PARITY_FACET_COUNTS). Client is one.
type IndexStamper interface {
	IndexUpdatedAt(ctx context.Context, uid string) (string, error)
}

// ErrIndexForbidden is IndexUpdatedAt's error for a 401 or 403: the key may not read the index's
// metadata (the backend's `indexes.get` action), as opposed to a failed or malformed read.
var ErrIndexForbidden = errors.New("sitesearch: index info refused for the key")

// maxIndexInfoBody caps the bytes read from an index's metadata (`GET /indexes/<uid>`: its uid, primary
// key and two instants).
const maxIndexInfoBody = 64 << 10

// IndexUpdatedAt is the backend's `GET /indexes/<uid>` with the client's own host and bearer key: the
// index's `updatedAt`, as the backend writes it. A status other than 200, a body that is not an object
// with a non-empty string `updatedAt`, or a failed call is an error. No Accept-Encoding is asked, so
// the body comes as it is.
func (c *Client) IndexUpdatedAt(ctx context.Context, uid string) (string, error) {
	key := c.keys.Key()
	status, raw, err := c.indexInfo(ctx, uid, key)
	if err != nil {
		return "", err
	}
	if retry, ok := c.keys.RetryKey(key, status, raw); ok {
		if status, raw, err = c.indexInfo(ctx, uid, retry); err != nil {
			return "", err
		}
		c.keys.Resent(retry, status, raw)
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return "", fmt.Errorf("%w (status %d)", ErrIndexForbidden, status)
	}
	if status != http.StatusOK {
		return "", fmt.Errorf("sitesearch: index info status %d", status)
	}
	if len(raw) > maxIndexInfoBody {
		return "", fmt.Errorf("sitesearch: index info past %d bytes", maxIndexInfoBody)
	}
	var info struct {
		UpdatedAt *string `json:"updatedAt"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return "", err
	}
	if info.UpdatedAt == nil || *info.UpdatedAt == "" {
		return "", errors.New("sitesearch: index info without updatedAt")
	}
	return *info.UpdatedAt, nil
}

// indexInfo is one `GET /indexes/<uid>` of IndexUpdatedAt's, with apiKey as its bearer key: the
// status and up to maxIndexInfoBody+1 bytes of the body.
func (c *Client) indexInfo(ctx context.Context, uid, apiKey string) (int, []byte, error) {
	hr, err := http.NewRequestWithContext(ctx, http.MethodGet, c.host+"/indexes/"+url.PathEscape(uid), nil)
	if err != nil {
		return 0, nil, err
	}
	if apiKey != "" {
		hr.Header.Set("Authorization", "Bearer "+apiKey)
	}
	res, err := c.http.Do(hr) //nolint:gosec // G704: the configured search host, not a request-derived URL
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = res.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxIndexInfoBody+1))
	if err != nil {
		return 0, nil, err
	}
	return res.StatusCode, raw, nil
}

// responseEncoding is the encoding the body came in: the Content-Encoding header, or `gzip` when
// net/http decoded it (and removed the header); `identity` for none.
func responseEncoding(res *http.Response) string {
	if res.Uncompressed {
		return "gzip"
	}
	if e := strings.Join(res.Header.Values("Content-Encoding"), ", "); e != "" {
		return e
	}
	return "identity"
}

// errEncoding is a response in an encoding the client did not ask (or several): the call fails, and
// the request falls back (`search-upstream-unavailable`).
var errEncoding = errors.New("sitesearch: unexpected content-encoding")

// readBody reads the response body (decoded, when the client asked the encoding itself), at most
// maxUpstreamBody decoded bytes.
func (c *Client) readBody(ctx context.Context, res *http.Response) ([]byte, error) {
	_, phase := tracing.StartPhase(ctx, tracing.PhaseSearchReadBody)
	defer phase.End()
	var src io.Reader = res.Body
	var wire *countingReader
	if c.acceptEncoding != "" {
		wire = &countingReader{r: res.Body}
		dec, done, err := c.decoder(res.Header.Values("Content-Encoding"), wire)
		if err != nil {
			return nil, err
		}
		defer done()
		src = dec
	}
	raw, err := io.ReadAll(io.LimitReader(src, maxUpstreamBody+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxUpstreamBody {
		return nil, fmt.Errorf("sitesearch: response past %d bytes", maxUpstreamBody)
	}
	phase.SetInt(tracing.AttrResponseBytes, len(raw))
	if wire != nil {
		phase.Set(attrWireBytes.Int64(wire.n))
	}
	return raw, nil
}

// decoder is the reader of a body sent in encodings (the Content-Encoding header's values): the body as
// it is for none or `identity`, a gzip reader for `gzip`, a brotli reader for `br` when it was asked.
// Anything else, several encodings included, is errEncoding. done returns a pooled reader.
func (c *Client) decoder(encodings []string, body io.Reader) (io.Reader, func(), error) {
	if len(encodings) > 1 {
		return nil, nil, errEncoding
	}
	enc := ""
	if len(encodings) == 1 {
		enc = strings.ToLower(strings.TrimSpace(encodings[0]))
	}
	switch {
	case enc == "" || enc == "identity":
		return body, func() {}, nil
	case enc == "gzip":
		zr, _ := gzipReaders.Get().(*gzip.Reader)
		if zr == nil {
			zr = new(gzip.Reader)
		}
		if err := zr.Reset(body); err != nil {
			gzipReaders.Put(zr)
			return nil, nil, err
		}
		return zr, func() { gzipReaders.Put(zr) }, nil
	case enc == "br" && c.acceptEncoding == acceptBrotliGzip:
		return brotli.NewReader(body), func() {}, nil
	}
	return nil, nil, errEncoding
}

// gzipReaders are the gzip decoders reused across calls (Reset rearms one for the next body).
var gzipReaders sync.Pool

// countingReader counts the bytes read through it: the body's size on the wire.
type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// callTrace is a sampled call's connection timings (net/http/httptrace), read once the headers are in.
type callTrace struct {
	mu        sync.Mutex
	start     time.Time
	reused    bool
	firstByte time.Time
	tlsStart  time.Time
	tlsDone   time.Time
}

func (t *callTrace) clientTrace() *httptrace.ClientTrace {
	return &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			t.mu.Lock()
			t.reused = info.Reused
			t.mu.Unlock()
		},
		TLSHandshakeStart: func() {
			t.mu.Lock()
			t.tlsStart = time.Now()
			t.mu.Unlock()
		},
		TLSHandshakeDone: func(tls.ConnectionState, error) {
			t.mu.Lock()
			t.tlsDone = time.Now()
			t.mu.Unlock()
		},
		GotFirstResponseByte: func() {
			t.mu.Lock()
			t.firstByte = time.Now()
			t.mu.Unlock()
		},
	}
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

func (t *callTrace) attrs() []attribute.KeyValue {
	t.mu.Lock()
	defer t.mu.Unlock()
	kv := []attribute.KeyValue{attrConnReused.Bool(t.reused)}
	if !t.firstByte.IsZero() {
		kv = append(kv, attrTTFB.Float64(ms(t.firstByte.Sub(t.start))))
	}
	if !t.tlsStart.IsZero() && !t.tlsDone.IsZero() {
		kv = append(kv, attrTLS.Float64(ms(t.tlsDone.Sub(t.tlsStart))))
	}
	return kv
}

// Recorded is the search response Node recorded for a sampled request: the shadow reshapes it instead
// of asking the backend again, so the comparison is deterministic and costs the backend nothing.
type Recorded struct {
	Body []byte
}

// Post answers every call with the recorded 200 (Node posts only the samples it answered 200, which
// needed a 200 from the backend).
func (r Recorded) Post(context.Context, string, []byte) (*Response, error) {
	return &Response{Status: http.StatusOK, Body: r.Body}, nil
}
