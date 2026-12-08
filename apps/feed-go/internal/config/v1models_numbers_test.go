package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_IDS_NUMBER, FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING and
// FEED_GO_V1_MODELS_ID_ANSWER_ID (and the later ID_ANSWER_LAG_FLAGGED, ID_ANSWER_ROWS_DROPPED and
// TRAINING_DATA_DRIFT_OMIT) are each off unless set to a true value, and each is its own switch. Red
// before each change: that one was not read.
func TestLoadV1ModelsNumberSwitches(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_SERVE_IDS_NUMBER", "FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING", "FEED_GO_V1_MODELS_ID_ANSWER_ID", "FEED_GO_V1_MODELS_ID_ANSWER_LAG_FLAGGED", "FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED", "FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT"}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			got := []bool{c.ServeIDsNumber, c.ServeQueryEncoding, c.AnswerID, c.IDAnswerLagFlagged, c.IDAnswerRowsDropped, c.TrainingDataDriftOmit}
			for j := range names {
				if w := want && i == j; got[j] != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got[j], w)
				}
			}
		}
	}
}
