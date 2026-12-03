package jspack

import "testing"

// msgpackr packs a JS BigInt as int64 (0xd3) or uint64 (0xcf) and reads it back as a BigInt (the
// bytes are msgpackr 1.11's for 5n, -5n and 2n ** 64n - 1n). DecodeBigInt surfaces those as BigInt;
// Decode keeps reading them as float64, the reading its other callers were built on.
func TestDecodeBigInt(t *testing.T) {
	for _, c := range []struct {
		b      []byte
		digits string
		f      float64
	}{
		{[]byte{0xd3, 0, 0, 0, 0, 0, 0, 0, 0x05}, "5", 5},
		{[]byte{0xd3, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfb}, "-5", -5},
		{[]byte{0xcf, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff}, "18446744073709551615", 18446744073709551615},
	} {
		if v, err := DecodeBigInt(c.b); err != nil || v != BigInt(c.digits) {
			t.Errorf("DecodeBigInt(%x) = %#v, %v; want BigInt(%q)", c.b, v, err, c.digits)
		}
		if v, err := Decode(c.b); err != nil || v != c.f {
			t.Errorf("Decode(%x) = %#v, %v; want float64 %v", c.b, v, err, c.f)
		}
	}
	// Control: the other integer codes and a float64 past 32 bits stay numbers under DecodeBigInt.
	for _, b := range [][]byte{{0x05}, {0xce, 0xff, 0xff, 0xff, 0xff}, {0xd2, 0x80, 0, 0, 0}, {0xcb, 0x42, 0x70, 0, 0, 0, 0, 0, 0}} {
		if v, err := DecodeBigInt(b); err != nil {
			t.Errorf("DecodeBigInt(%x): %v", b, err)
		} else if _, isNum := v.(float64); !isNum {
			t.Errorf("DecodeBigInt(%x) = %#v, want a float64", b, v)
		}
	}
}
