package integration

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"testing"
	"time"

	"tiphys/internal/application"
	"tiphys/internal/domain"
)

// grantFileActions adds the file actions to the seeded team grant.
func (e *env) grantFileActions(actions ...domain.Action) {
	e.t.Helper()
	ctx := context.Background()
	grants, _ := e.store.Repos().Grants.List(ctx)
	g := grants[0]
	g.Actions = append(g.Actions, actions...)
	if err := e.store.Repos().Grants.Update(ctx, g); err != nil {
		e.t.Fatal(err)
	}
	e.policy.Changed(ctx)
}

func fileURL(path string) string {
	return wl + "/pods/payments-api-abc/file?container=app&path=" + url.QueryEscape(path)
}

func TestFileDownload(t *testing.T) {
	e := newEnv(t)
	dev := e.login(e.devID)
	ctx := context.Background()
	data := []byte("key=value\n")
	e.kube.setFile("payments-api-abc", "app", "/etc/app/config.env", data)
	fileEvents := func(typ string) []domain.AuditEvent {
		evs, _ := e.store.Repos().Audit.List(ctx, application.AuditFilter{EventType: typ})
		return evs
	}

	// exec does not include file-download.
	if status, m, _ := dev.get(fileURL("/etc/app/config.env")); status != 403 || errDetailReason(m) != "no_grant" {
		t.Fatalf("exec only: %d %v", status, m)
	}
	e.grantFileActions(domain.ActionFileDownload)

	status, _, raw := dev.get(fileURL("/etc/app/config.env"))
	if status != 200 || !bytes.Equal(raw, data) {
		t.Fatalf("download: %d %q", status, raw)
	}
	sum := sha256.Sum256(data)
	waitFor(t, 3*time.Second, "download audited", func() bool { return len(fileEvents(domain.EventFileDownload)) == 2 })
	done, started := fileEvents(domain.EventFileDownload)[0], fileEvents(domain.EventFileDownload)[1] // newest first
	if started.Result != domain.ResultAllowed {
		t.Fatalf("started event: %+v", started)
	}
	key, _ := done.Details["objectKey"].(string)
	if done.Result != domain.ResultSucceeded || done.Action != "file-download" || done.Pod != "payments-api-abc" || done.Container != "app" ||
		done.Details["path"] != "/etc/app/config.env" || done.Details["sha256"] != hex.EncodeToString(sum[:]) || done.Details["bytes"] != float64(len(data)) {
		t.Fatalf("outcome event: %+v", done)
	}
	e.rec.mu.Lock()
	stored := e.rec.transfers[key]
	e.rec.mu.Unlock()
	if !bytes.Equal(stored, data) {
		t.Fatalf("stored copy at %q: %q", key, stored)
	}

	// The container's refusal, a bad path and the size limit.
	if status, m, _ := dev.get(fileURL("/etc/missing")); status != 422 || errCode(m) != "file_failed" || m["error"].(map[string]any)["message"] != "cat: /etc/missing: No such file or directory" {
		t.Fatalf("missing file: %d %v", status, m)
	}
	if status, m, _ := dev.get(fileURL("/etc/../etc/passwd")); status != 422 || errCode(m) != "invalid" {
		t.Fatalf("unclean path: %d %v", status, m)
	}
	admin := e.login(e.adminID)
	if status, m, _ := admin.do("PATCH", "/api/v1/admin/settings", map[string]any{"transferMaxMB": 1}); status != 200 {
		t.Fatalf("set limit: %d %v", status, m)
	}
	e.kube.setFile("payments-api-abc", "app", "/tmp/big", make([]byte, 1<<20+1))
	if status, m, _ := dev.get(fileURL("/tmp/big")); status != 413 || errCode(m) != "file_too_large" {
		t.Fatalf("too large: %d %v", status, m)
	}

	// No copy storage, no transfer.
	e.rec.setDown(true)
	if status, m, _ := dev.get(fileURL("/etc/app/config.env")); status != 503 || errCode(m) != "copy_storage_unavailable" {
		t.Fatalf("storage down: %d %v", status, m)
	}
	e.rec.setDown(false)

	// Admins and auditors read the stored copy, and the read is audited.
	copyURL := fmt.Sprintf("/api/v1/audit/%d/file", done.ID)
	aud := e.login(e.audID)
	if status, _, raw := aud.get(copyURL); status != 200 || !bytes.Equal(raw, data) {
		t.Fatalf("copy: %d %q", status, raw)
	}
	if evs := fileEvents(domain.EventFileCopy); len(evs) != 1 || evs[0].Username != "leila" || evs[0].Details["transferUser"] != "sara" {
		t.Fatalf("copy audit: %+v", evs)
	}
	if status, _, _ := dev.get(copyURL); status != 403 {
		t.Fatalf("copy as user: %d", status)
	}
	if status, _, _ := aud.get(fmt.Sprintf("/api/v1/audit/%d/file", started.ID)); status != 404 {
		t.Fatalf("copy of a started event: %d", status)
	}
}

// upload posts raw bytes as the browser does.
func (c *client) upload(path string, data []byte) (int, map[string]any) {
	c.e.t.Helper()
	req, _ := http.NewRequest("POST", c.e.srv.URL+path, bytes.NewReader(data))
	req.AddCookie(&http.Cookie{Name: "tiphys_session", Value: c.token})
	req.Header.Set("X-CSRF-Token", c.csrf)
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		c.e.t.Fatalf("upload %s: %v", path, err)
	}
	defer resp.Body.Close()
	var m map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&m)
	return resp.StatusCode, m
}

func TestFileUpload(t *testing.T) {
	e := newEnv(t)
	dev := e.login(e.devID)
	ctx := context.Background()
	data := []byte("feature_flag=true\n")
	uploads := func() []domain.AuditEvent {
		evs, _ := e.store.Repos().Audit.List(ctx, application.AuditFilter{EventType: domain.EventFileUpload})
		return evs
	}
	inPod := func(path string) []byte {
		e.kube.mu.Lock()
		defer e.kube.mu.Unlock()
		return e.kube.files[fileKey("payments-api-abc", "app", path)]
	}

	// Neither exec nor file-download includes upload.
	e.grantFileActions(domain.ActionFileDownload)
	if status, m := dev.upload(fileURL("/tmp/flags.env"), data); status != 403 || errDetailReason(m) != "no_grant" {
		t.Fatalf("without file-upload: %d %v", status, m)
	}
	e.grantFileActions(domain.ActionFileUpload)

	status, m := dev.upload(fileURL("/tmp/flags.env"), data)
	sum := sha256.Sum256(data)
	if status != 200 || m["sha256"] != hex.EncodeToString(sum[:]) || m["bytes"] != float64(len(data)) || !bytes.Equal(inPod("/tmp/flags.env"), data) {
		t.Fatalf("upload: %d %v, in pod %q", status, m, inPod("/tmp/flags.env"))
	}
	waitFor(t, 3*time.Second, "upload audited", func() bool { return len(uploads()) == 2 })
	done := uploads()[0]
	key, _ := done.Details["objectKey"].(string)
	e.rec.mu.Lock()
	stored := e.rec.transfers[key]
	e.rec.mu.Unlock()
	if done.Result != domain.ResultSucceeded || done.Action != "file-upload" || done.Details["path"] != "/tmp/flags.env" || done.Details["overwrite"] != false || !bytes.Equal(stored, data) {
		t.Fatalf("outcome %+v, stored %q", done, stored)
	}

	// An existing file needs overwrite; the refused upload's copy is still kept.
	changed := []byte("feature_flag=false\n")
	if status, m := dev.upload(fileURL("/tmp/flags.env"), changed); status != 422 || errCode(m) != "file_failed" {
		t.Fatalf("existing file: %d %v", status, m)
	}
	waitFor(t, 3*time.Second, "refusal audited", func() bool { return len(uploads()) == 4 })
	if refused := uploads()[0]; refused.Result != domain.ResultFailed || refused.Details["objectKey"] == nil {
		t.Fatalf("refused upload: %+v", refused)
	}
	if status, m := dev.upload(fileURL("/tmp/flags.env")+"&overwrite=true", changed); status != 200 || !bytes.Equal(inPod("/tmp/flags.env"), changed) {
		t.Fatalf("overwrite: %d %v", status, m)
	}

	// Over the limit nothing reaches the pod or the storage.
	admin := e.login(e.adminID)
	if status, m, _ := admin.do("PATCH", "/api/v1/admin/settings", map[string]any{"transferMaxMB": 1}); status != 200 {
		t.Fatalf("set limit: %d %v", status, m)
	}
	if status, m := dev.upload(fileURL("/tmp/big"), make([]byte, 1<<20+1)); status != 413 || errCode(m) != "file_too_large" || inPod("/tmp/big") != nil {
		t.Fatalf("too large: %d %v", status, m)
	}
	e.rec.setDown(true)
	if status, m := dev.upload(fileURL("/tmp/other"), data); status != 503 || errCode(m) != "copy_storage_unavailable" || inPod("/tmp/other") != nil {
		t.Fatalf("storage down: %d %v", status, m)
	}
	e.rec.setDown(false)

	// Uploads need the CSRF token like every other write.
	req, _ := http.NewRequest("POST", e.srv.URL+fileURL("/tmp/csrf"), bytes.NewReader(data))
	req.AddCookie(&http.Cookie{Name: "tiphys_session", Value: dev.token})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 403 || inPod("/tmp/csrf") != nil {
		t.Fatalf("without CSRF: %d", resp.StatusCode)
	}
}
