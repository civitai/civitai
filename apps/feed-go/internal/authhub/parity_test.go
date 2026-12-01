package authhub

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// sibling is the other module's copy of this package (see the package comment in hub.go).
var sibling = filepath.Join("..", "..", "..", "beacon-go", "internal", "authhub")

// The two copies are byte-identical, file for file, except for this test (which names the other copy).
// A change to one that is not made to the other fails here, in either module's CI.
func TestCopiesAreIdentical(t *testing.T) {
	if diffs := copyDiffs(".", sibling); len(diffs) != 0 {
		t.Fatalf("the copies of package authhub differ (change both together): %v", diffs)
	}
}

// The comparison can fail: a drifted hub.go, and a missing file, are reported.
func TestCopyDiffsDetectsDrift(t *testing.T) {
	drifted, missing := t.TempDir(), t.TempDir()
	open := func(dir string) *os.Root {
		r, err := os.OpenRoot(dir)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = r.Close() })
		return r
	}
	here, driftedRoot, missingRoot := os.DirFS("."), open(drifted), open(missing)
	// Every compared file is copied, so the only differences are the ones made below.
	entries, dirErr := os.ReadDir(".")
	if dirErr != nil {
		t.Fatal(dirErr)
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && e.Name() != "parity_test.go" {
			names = append(names, e.Name())
		}
	}
	for _, name := range names {
		b, err := fs.ReadFile(here, name)
		if err != nil {
			t.Fatal(err)
		}
		if err := missingRoot.WriteFile(name, b, 0o600); err != nil {
			t.Fatal(err)
		}
		if name == "hub.go" {
			b = append(b, "\n// drift\n"...)
		}
		if err := driftedRoot.WriteFile(name, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := missingRoot.Remove("hub_test.go"); err != nil {
		t.Fatal(err)
	}
	if diffs := copyDiffs(".", drifted); !slices.Equal(diffs, []string{"hub.go differs"}) {
		t.Fatalf("drifted copy: %v, want [hub.go differs]", diffs)
	}
	if diffs := copyDiffs(".", missing); len(diffs) == 0 {
		t.Fatal("a copy without hub_test.go passed")
	}
}

// copyDiffs compares the non-directory files of two directories, parity_test.go excepted.
func copyDiffs(here, there string) []string {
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
	if !slices.Contains(mine, "hub.go") || !slices.Contains(mine, "hub_test.go") {
		return []string{fmt.Sprintf("files %v, want hub.go and hub_test.go among them", mine)}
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
