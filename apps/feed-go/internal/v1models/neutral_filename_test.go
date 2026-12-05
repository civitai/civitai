package v1models

import "testing"

// A neutral model's files share their type's name; the download names must still differ, as
// neutralVersionFileName (src/utils/model-file-naming.ts) tells them apart.
func TestNeutralVersionFileName(t *testing.T) {
	full := nameFile{id: 1, hasID: true, name: "secret-full.safetensors", typ: "Model", size: "full"}
	pruned := nameFile{id: 2, hasID: true, name: "secret-pruned.safetensors", typ: "Model", size: "pruned"}
	vae := nameFile{id: 3, hasID: true, name: "secret.vae.pt", typ: "VAE"}
	free := nameFile{id: 4, hasID: true, name: "other.safetensors", typ: "Model", fp: "my-custom-fp"}
	cases := []struct {
		f     nameFile
		files []nameFile
		want  string
	}{
		{full, []nameFile{full}, "LoRA.safetensors"},
		{vae, []nameFile{full, vae}, "LoRA VAE.pt"},
		{full, []nameFile{full, pruned}, "LoRA_full.safetensors"},
		{pruned, []nameFile{full, pruned}, "LoRA_pruned.safetensors"},
		// fp is free text: an unknown value is no suffix, so the file id tells it apart.
		{free, []nameFile{full, free}, "LoRA_4.safetensors"},
	}
	for _, c := range cases {
		if got := neutralVersionFileName("LORA", c.f, c.files); got != c.want {
			t.Errorf("%s among %d files: got %q, want %q", c.f.name, len(c.files), got, c.want)
		}
	}
}
