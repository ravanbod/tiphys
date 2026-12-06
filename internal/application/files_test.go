package application

import "testing"

func TestTransferLimits(t *testing.T) {
	s := &FileTransferService{active: map[int64]int{}}
	var releases []func()
	take := func(user int64) error {
		r, err := s.acquire(user)
		if err == nil {
			releases = append(releases, r)
		}
		return err
	}
	for range maxTransfersPerUser {
		if err := take(1); err != nil {
			t.Fatal(err)
		}
	}
	if err := take(1); err != ErrTooManyTransfers {
		t.Fatalf("over the user limit: %v", err)
	}
	for u := int64(2); len(releases) < maxTransfers; u++ {
		if err := take(u); err != nil {
			t.Fatal(err)
		}
	}
	if err := take(99); err != ErrTooManyTransfers {
		t.Fatalf("over the total: %v", err)
	}
	releases[0]()
	if err := take(99); err != nil {
		t.Fatalf("after a release: %v", err)
	}
	for _, r := range releases[1:] {
		r()
	}
	if s.total != 0 || len(s.active) != 0 {
		t.Fatalf("left: total %d, active %v", s.total, s.active)
	}
}

func TestCheckSpool(t *testing.T) {
	ok := &FileTransferService{spoolDir: t.TempDir()}
	if err := ok.CheckSpool(); err != nil {
		t.Fatal(err)
	}
	missing := &FileTransferService{spoolDir: t.TempDir() + "/absent"}
	if err := missing.CheckSpool(); err == nil {
		t.Fatal("a missing spool directory passed")
	}
}
