package feed

import (
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// v1RoutingPortsOn is v1InputPortsOn with the production shape switches (imageId, a modelId alone,
// withTags) and FEED_GO_V1_IMAGES_ANSWER_INPUT_ROUTING on.
var v1RoutingPortsOn = func() V1Ports {
	p := v1InputPortsOn
	p.ImageID, p.ModelOnly, p.WithTags, p.AnswerInputRouting = true, true, true, true
	return p
}()

// The `/api/v1/images` 400 to a query that also takes one of this service's routing checks
// (`v1-user-zero`, `v1-image-id`, `v1-model-only`, `v1-with-tags`): the app's handler runs
// imagesEndpointSchema.safeParse first and writes `res.status(400).json({ error })` before it routes,
// so the routing check never decides it. Each body literal as the app's own stack wrote it
// (imagesEndpointSchema.safeParse over Next's req.query, zod 4.6.7, JSON.stringify({ error }),
// 2026-12-02). Off, each is handed back with the reason it had. Red before the change: every one was
// its fallback with the switch on too.
func TestV1InputRoutingAnswersAsTheAppWritesThem(t *testing.T) {
	const (
		imageIDNaN         = `{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'12ab34cd' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"imageId\"\n    ]\n  }\n]"}}`
		userIDNaN          = `{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'abc' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"userId\"\n    ]\n  }\n]"}}`
		periodX            = `{"error":{"name":"ZodError","message":"[\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"Day\",\n      \"Week\",\n      \"Month\",\n      \"Year\",\n      \"AllTime\"\n    ],\n    \"path\": [\n      \"period\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"Day\\\"|\\\"Week\\\"|\\\"Month\\\"|\\\"Year\\\"|\\\"AllTime\\\"\"\n  }\n]"}}`
		typeQ              = `{"error":{"name":"ZodError","message":"[\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"image\",\n      \"video\",\n      \"audio\"\n    ],\n    \"path\": [\n      \"type\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"image\\\"|\\\"video\\\"|\\\"audio\\\"\"\n  }\n]"}}`
		imageIDAndUsername = `{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'abc' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"imageId\"\n    ]\n  },\n  {\n    \"origin\": \"string\",\n    \"code\": \"invalid_format\",\n    \"format\": \"regex\",\n    \"pattern\": \"/^[A-Za-z0-9_]*$/\",\n    \"path\": [\n      \"username\"\n    ],\n    \"message\": \"The \\\"username\\\" field can only contain letters, numbers, and _.\"\n  }\n]"}}`
		modelVersionIDNaN  = `{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'abc' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"modelVersionId\"\n    ]\n  }\n]"}}`
		limitNaN           = `{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'abc' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"limit\"\n    ]\n  }\n]"}}`
	)
	for _, c := range []struct {
		name, query string
		// drop turns a production shape switch off for the case: "model-only" or "with-tags".
		drop, offReason, body string
	}{
		{"an imageId Number() reads as NaN (it reads as 0 to the imageId check)", "imageId=12ab34cd&nsfw=X&limit=1", "", "v1-input-number", imageIDNaN},
		{"a userId Number() reads as NaN", "userId=abc", "", "v1-input-number", userIDNaN},
		{"imageId=0 before a later key's issue", "imageId=0&period=x", "", "v1-image-id", periodX},
		{"userId=0 before a later key's issue", "userId=0&type=q", "", "v1-user-zero", typeQ},
		{"both checks, every key still read", "imageId=abc&userId=0&username=a-b", "", "v1-input-number", imageIDAndUsername},
		{"a modelId whose version is NaN, the modelId port off", "modelId=5&modelVersionId=abc", "model-only", "v1-input-number", modelVersionIDNaN},
		{"withTags=true with its port off", "withTags=true&period=x", "with-tags", "v1-input-period", periodX},
		{"withTags, userId=0 and a NaN limit", "withTags=true&userId=0&limit=abc", "with-tags", "v1-input-number", limitNaN},
	} {
		t.Run(c.name, func(t *testing.T) {
			on := v1RoutingPortsOn
			switch c.drop {
			case "model-only":
				on.ModelOnly = false
			case "with-tags":
				on.WithTags = false
			}
			_, err := ParseV1With(c.query, on)
			a, ok := nodeanswer.From(err)
			if !ok || a.Kind != nodeanswer.V1ImagesInputInvalid || a.Status != 400 || a.CacheControl != "" || string(a.Body) != c.body {
				t.Fatalf("on: %+v (%v)\n got body %s\nwant body %s", a, err, a.Body, c.body)
			}
			off := on
			off.AnswerInputRouting = false
			_, err = ParseV1With(c.query, off)
			if _, answered := nodeanswer.From(err); answered || fallback.Reason(err) != c.offReason {
				t.Fatalf("off: %v (answered %v), want the plain %s", err, answered, c.offReason)
			}
		})
	}
}

// What the switch leaves handed back, with it on: a routing check with no issue anywhere keeps its
// own reason (ahead of a value the schema takes that is not served, as before), an issue whose switch
// is off keeps the routing reason the query had, and a NaN value this service cannot write
// (non-ASCII) stays v1-input-number.
func TestV1InputRoutingLeaves(t *testing.T) {
	noPeriod := v1RoutingPortsOn
	noPeriod.AnswerInputPeriod = false
	for _, c := range []struct {
		query  string
		ports  V1Ports
		reason string
	}{
		{"imageId=0", v1RoutingPortsOn, "v1-image-id"},
		{"imageId=-5", v1RoutingPortsOn, "v1-image-id"},
		{"userId=0&period=Day", v1RoutingPortsOn, "v1-user-zero"},
		{"imageId=0&page=%2B5", v1RoutingPortsOn, "v1-image-id"},
		{"page=%2B5&userId=0", v1RoutingPortsOn, "v1-user-zero"},
		{"imageId=0&period=x", noPeriod, "v1-image-id"},
		{"imageId=%C3%A9", v1RoutingPortsOn, "v1-input-number"},
		{"imageId=%C3%A9&period=x", v1RoutingPortsOn, "v1-input-number"},
	} {
		_, err := ParseV1With(c.query, c.ports)
		if _, answered := nodeanswer.From(err); answered || fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v (answered %v), want the plain %s", c.query, err, answered, c.reason)
		}
	}
}

// An answer that needed the switch names the input-routing port after its issues' ports; one that
// did not, does not.
func TestV1InputRoutingAnswerPorts(t *testing.T) {
	for query, want := range map[string]string{
		"imageId=abc":        "input-number,input-routing",
		"imageId=0&period=x": "input-period,input-routing",
		"imageId=5&period=x": "input-period",
	} {
		_, err := ParseV1With(query, v1RoutingPortsOn)
		a, ok := nodeanswer.From(err)
		if !ok {
			t.Fatalf("%s: %v, want an answer", query, err)
		}
		if got := strings.Join(a.Ports, ","); got != want {
			t.Errorf("%s: ports %q, want %q", query, got, want)
		}
	}
}
