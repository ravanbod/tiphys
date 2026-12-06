package kubeaccess

import (
	"bytes"
	"errors"
	"slices"
	"testing"
)

func TestReadFileCommand(t *testing.T) {
	if got := readFileCommand("/tmp/-n; rm -rf /"); !slices.Equal(got, []string{"cat", "--", "/tmp/-n; rm -rf /"}) {
		t.Fatalf("command: %q", got)
	}
}

func TestWriteFileCommand(t *testing.T) {
	path := `/tmp/a"; rm -rf / #`
	if got := writeFileCommand(path, 42, false); !slices.Equal(got, []string{"/bin/sh", "-c", "set -C\n" + writeFileScript, "tiphys-upload", path, "42"}) {
		t.Fatalf("no overwrite: %q", got)
	}
	if got := writeFileCommand(path, 42, true); !slices.Equal(got, []string{"/bin/sh", "-c", writeFileScript, "tiphys-upload", path, "42"}) {
		t.Fatalf("overwrite: %q", got)
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("disk full") }

func TestCappedWriter(t *testing.T) {
	var buf bytes.Buffer
	stopped := 0
	w := &cappedWriter{w: &buf, left: 5, stop: func() { stopped++ }}
	for _, chunk := range []string{"abc", "de", "fgh", "ij"} {
		if n, err := w.Write([]byte(chunk)); n != len(chunk) || err != nil {
			t.Fatalf("write %q: %d %v", chunk, n, err)
		}
	}
	if buf.String() != "abcde" || w.n != 5 || !w.full || stopped != 1 {
		t.Fatalf("got %q n=%d full=%v stopped=%d", buf.String(), w.n, w.full, stopped)
	}

	// Exactly the limit is not too large.
	buf.Reset()
	w = &cappedWriter{w: &buf, left: 3}
	w.Write([]byte("abc"))
	if w.full || buf.String() != "abc" {
		t.Fatalf("at the limit: full=%v %q", w.full, buf.String())
	}

	stopped = 0
	w = &cappedWriter{w: failingWriter{}, left: 10, stop: func() { stopped++ }}
	w.Write([]byte("a"))
	w.Write([]byte("b"))
	if w.err == nil || stopped != 1 {
		t.Fatalf("failing writer: err=%v stopped=%d", w.err, stopped)
	}
}
