package commentv3

import (
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

// OtherEntityTypes is CommentEntityType (the Prisma enum getCommentSectionSchema reads) without image and
// model, in the enum's order: a member added or removed there fails here, so the label set stays the enum.
func TestOtherEntityTypesAreTheEnum(t *testing.T) {
	b, err := os.ReadFile("../../../../packages/civitai-db-schema/prisma/schema.full.prisma")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?s)enum CommentEntityType \{(.*?)\}`).FindSubmatch(b)
	if m == nil {
		t.Fatal("no CommentEntityType enum in the schema")
	}
	var members []string
	for _, line := range strings.Split(string(m[1]), "\n") {
		if f := strings.Fields(line); len(f) > 0 && !strings.HasPrefix(f[0], "//") {
			members = append(members, f[0])
		}
	}
	// Positive control: the enum's two ported members are there.
	if len(members) < 3 || !strings.Contains(" "+strings.Join(members, " ")+" ", " image ") || !strings.Contains(" "+strings.Join(members, " ")+" ", " model ") {
		t.Fatalf("enum members %v, want image and model among them", members)
	}
	var others []string
	for _, e := range members {
		if e != "image" && e != "model" {
			others = append(others, e)
		}
	}
	if !reflect.DeepEqual(OtherEntityTypes, others) {
		t.Errorf("OtherEntityTypes %v, want the enum's %v", OtherEntityTypes, others)
	}
}

// The label is the entity type for an enum member other than image and model, else invalid.
func TestOtherEntityTypeLabel(t *testing.T) {
	for in, want := range map[any]string{
		"post": "post", "article": "article", "featurePage": "featurePage", "postText": "postText",
		"Post": EntityInvalid, "image": EntityInvalid, "model": EntityInvalid, "": EntityInvalid, "nope": EntityInvalid,
		float64(3): EntityInvalid, true: EntityInvalid, nil: EntityInvalid,
	} {
		if got := OtherEntityTypeLabel(in); got != want {
			t.Errorf("OtherEntityTypeLabel(%#v) = %q, want %q", in, got, want)
		}
	}
}
