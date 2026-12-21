package main

import (
	"os"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"
)

func TestTheWorkersTableIsUpToDate(t *testing.T) {
	stored, err := os.ReadFile("../../" + defaultOutput)
	if err != nil {
		t.Fatal(err)
	}
	if string(stored) != generate() {
		t.Fatalf("%s is out of date; run go run ./tools/foldtable", defaultOutput)
	}
}

// TestTheTableFoldsEveryCodePointToTheSmallestOfItsOrbit checks the table
// against Go's own case-insensitive comparison rather than against
// foldRune, the copy it is generated from: every code point folds to one
// that strings.EqualFold matches, the whole orbit folds to the same code
// point, and no member of the orbit is smaller.
func TestTheTableFoldsEveryCodePointToTheSmallestOfItsOrbit(t *testing.T) {
	folds := map[rune]rune{}
	for _, s := range spans() {
		for r := s.first; r <= s.last; r += max(s.step, 1) {
			folds[r] = r + s.delta
		}
	}
	fold := func(r rune) rune {
		if folded, listed := folds[r]; listed {
			return folded
		}
		return r
	}
	for r := rune(0); r <= utf8.MaxRune; r++ {
		if !utf8.ValidRune(r) {
			continue
		}
		folded := fold(r)
		switch {
		case !strings.EqualFold(string(r), string(folded)):
			t.Fatalf("U+%04X folds to U+%04X, which strings.EqualFold does not match", r, folded)
		case fold(unicode.SimpleFold(r)) != folded:
			t.Fatalf("U+%04X splits its orbit: it folds to U+%04X, U+%04X to U+%04X", r, folded, unicode.SimpleFold(r), fold(unicode.SimpleFold(r)))
		case folded > r:
			t.Fatalf("U+%04X folds to U+%04X, which is not the smallest of its orbit", r, folded)
		}
	}
}
