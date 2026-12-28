package config

import "testing"

// The images input, method and crawler switches each default off, read apart from one another, and
// five are refused at startup without the switch whose answer they widen, each with its own literal
// message.
func TestV1ImagesInputSwitches(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	names := []string{
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER", "FEED_GO_V1_IMAGES_ANSWER_INPUT_USERNAME",
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_PERIOD", "FEED_GO_V1_IMAGES_ANSWER_INPUT_TYPE",
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_IDS", "FEED_GO_V1_IMAGES_ANSWER_TAGS",
		"FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR", "FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS",
		"FEED_GO_V1_IMAGES_SERVE_CRAWLERS", "FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION",
		"FEED_GO_V1_IMAGES_ANSWER_INPUT_SPELLING", "FEED_GO_V1_IMAGES_ANSWER_INPUT_ROUTING",
	}
	read := func(c *Config) []bool {
		return []bool{c.V1ImagesAnswerInputNumber, c.V1ImagesAnswerInputUsername, c.V1ImagesAnswerInputPeriod,
			c.V1ImagesAnswerInputType, c.V1ImagesAnswerInputIDs, c.V1ImagesAnswerTags, c.V1ImagesAnswerDateCursor,
			c.V1ImagesServeOtherMethods, c.V1ImagesServeCrawlers, c.V1ImagesAnswerInputFraction, c.V1ImagesAnswerInputSpelling,
			c.V1ImagesAnswerInputRouting}
	}
	for _, n := range names {
		t.Setenv(n, "")
	}
	for i, n := range names {
		t.Setenv(n, "true")
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		for j, v := range read(c) {
			if v != (i == j) {
				t.Errorf("%s=true: %s reads %v", n, names[j], v)
			}
		}
		t.Setenv(n, "")
	}

	const (
		noTags   = "FEED_GO_V1_IMAGES_ANSWER_TAGS is on without FEED_GO_V1_IMAGES_SERVE_TAGS: a tags query is handed back before its parts are read, so it would answer none"
		noCursor = "FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR is on without FEED_GO_V1_IMAGES_ANSWER_CURSOR: the date cursor's 400 is written with the cursor answer that switch turns on"
		noMethod = "FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS is on without FEED_GO_V1_IMAGES_SERVE_METHODS: the images route decides a method other than GET only with that switch"
		noFrac   = "FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION is on without FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER or FEED_GO_V1_IMAGES_ANSWER_INPUT_IDS: it widens their answers, so alone it would answer none"
		noSpell  = "FEED_GO_V1_IMAGES_ANSWER_INPUT_SPELLING is on without FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER or FEED_GO_V1_IMAGES_ANSWER_INPUT_IDS: it widens their answers, so alone it would answer none"
	)
	for _, c := range []struct {
		name    string
		cfg     Config
		refusal string
	}{
		{"all off", Config{}, ""},
		{"tags with serve-tags", Config{V1ImagesAnswerTags: true, V1ImagesServeTags: true}, ""},
		{"tags alone", Config{V1ImagesAnswerTags: true}, noTags},
		{"date cursor with the cursor answer", Config{V1ImagesAnswerDateCursor: true, V1ImagesAnswerCursor: true}, ""},
		{"date cursor alone", Config{V1ImagesAnswerDateCursor: true}, noCursor},
		{"other methods with methods", Config{V1ImagesServeOtherMethods: true, V1ImagesServeMethods: true}, ""},
		{"other methods alone", Config{V1ImagesServeOtherMethods: true}, noMethod},
		{"fraction with the number answer", Config{V1ImagesAnswerInputFraction: true, V1ImagesAnswerInputNumber: true}, ""},
		{"fraction with the ids answer", Config{V1ImagesAnswerInputFraction: true, V1ImagesAnswerInputIDs: true}, ""},
		{"fraction alone", Config{V1ImagesAnswerInputFraction: true}, noFrac},
		{"fraction with only other answers", Config{V1ImagesAnswerInputFraction: true, V1ImagesAnswerTags: true, V1ImagesServeTags: true, V1ImagesAnswerInputType: true}, noFrac},
		{"spelling with the number answer", Config{V1ImagesAnswerInputSpelling: true, V1ImagesAnswerInputNumber: true}, ""},
		{"spelling with the ids answer", Config{V1ImagesAnswerInputSpelling: true, V1ImagesAnswerInputIDs: true}, ""},
		{"spelling alone", Config{V1ImagesAnswerInputSpelling: true}, noSpell},
		{"spelling beside fraction, neither base", Config{V1ImagesAnswerInputSpelling: true, V1ImagesAnswerInputFraction: true}, noFrac},
		{"the rest need nothing", Config{V1ImagesAnswerInputNumber: true, V1ImagesAnswerInputUsername: true, V1ImagesAnswerInputPeriod: true,
			V1ImagesAnswerInputType: true, V1ImagesAnswerInputIDs: true, V1ImagesServeCrawlers: true}, ""},
		{"routing alone (answers nothing by itself)", Config{V1ImagesAnswerInputRouting: true}, ""},
	} {
		err := c.cfg.ValidateV1ImagesInput()
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("%s: %v, want it to start", c.name, err)
		case c.refusal != "" && (err == nil || err.Error() != c.refusal):
			t.Errorf("%s: %v, want the refusal %q", c.name, err, c.refusal)
		}
	}
}
