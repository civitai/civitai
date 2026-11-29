package fliptuser

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// sibling is the other module's copy of this package (see the package comment in fliptuser.go).
var sibling = filepath.Join("..", "..", "..", "beacon-go", "internal", "fliptuser")

// The two copies are byte-identical, file for file, except for this test (which names the other copy).
// A change to one that is not made to the other fails here, in either module's CI.
func TestCopiesAreIdentical(t *testing.T) {
	if diffs := copyDiffs(sibling); len(diffs) != 0 {
		t.Fatalf("the copies of package fliptuser differ (change both together): %v", diffs)
	}
}

// The comparison can fail: a drifted fliptuser.go, a drifted vectors.json, and a missing file, are
// reported.
func TestCopyDiffsDetectsDrift(t *testing.T) {
	drifted, driftedVectors, missing := t.TempDir(), t.TempDir(), t.TempDir()
	open := func(dir string) *os.Root {
		r, err := os.OpenRoot(dir)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = r.Close() })
		return r
	}
	here, driftedRoot, driftedVectorsRoot, missingRoot := os.DirFS("."), open(drifted), open(driftedVectors), open(missing)
	for _, name := range []string{"fliptuser.go", "fliptuser_test.go", "vectors.json"} {
		b, err := fs.ReadFile(here, name)
		if err != nil {
			t.Fatal(err)
		}
		if err := missingRoot.WriteFile(name, b, 0o600); err != nil {
			t.Fatal(err)
		}
		d, dv := b, b
		switch name {
		case "fliptuser.go":
			d = append(append([]byte{}, b...), "\n// drift\n"...)
		case "vectors.json":
			dv = append(append([]byte{}, b...), ' ')
		}
		if err := driftedRoot.WriteFile(name, d, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := driftedVectorsRoot.WriteFile(name, dv, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := missingRoot.Remove("fliptuser_test.go"); err != nil {
		t.Fatal(err)
	}
	if diffs := copyDiffs(drifted); !slices.Equal(diffs, []string{"fliptuser.go differs"}) {
		t.Fatalf("drifted copy: %v, want [fliptuser.go differs]", diffs)
	}
	if diffs := copyDiffs(driftedVectors); !slices.Equal(diffs, []string{"vectors.json differs"}) {
		t.Fatalf("drifted vectors: %v, want [vectors.json differs]", diffs)
	}
	if diffs := copyDiffs(missing); len(diffs) == 0 {
		t.Fatal("a copy without fliptuser_test.go passed")
	}
}

// copyDiffs compares the non-directory files of this package's directory with there's, parity_test.go
// excepted.
func copyDiffs(there string) []string {
	const here = "."
	list := func(dir string) ([]string, error) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return nil, err
		}
		var names []string
		for _, e := range entries {
			if !e.IsDir() && e.Name() != "parity_test.go" {
				names = append(names, e.Name())
			}
		}
		return names, nil
	}
	mine, err := list(here)
	if err != nil {
		return []string{err.Error()}
	}
	theirs, err := list(there)
	if err != nil {
		return []string{err.Error()}
	}
	if !slices.Equal(mine, theirs) {
		return []string{fmt.Sprintf("files %v here, %v there", mine, theirs)}
	}
	// An empty pair of directories would compare equal vacuously.
	if !slices.Contains(mine, "fliptuser.go") || !slices.Contains(mine, "fliptuser_test.go") || !slices.Contains(mine, "vectors.json") {
		return []string{fmt.Sprintf("files %v, want fliptuser.go, fliptuser_test.go and vectors.json among them", mine)}
	}
	var diffs []string
	for _, name := range mine {
		a, errA := fs.ReadFile(os.DirFS(here), name)
		b, errB := fs.ReadFile(os.DirFS(there), name)
		if errA != nil || errB != nil || !bytes.Equal(a, b) {
			diffs = append(diffs, name+" differs")
		}
	}
	return diffs
}
