package application

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path"
	"sync"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"tiphys/internal/domain"
	"tiphys/internal/monitoring"
)

// MaxTransferMB is the highest transfer limit an admin may set.
const MaxTransferMB = 1024

const (
	// maxTransfersPerUser and maxTransfers bound the transfers running at
	// once; each holds a spool file of up to the transfer limit, so the
	// portal's spool disk needs maxTransfers times that limit.
	maxTransfersPerUser = 2
	maxTransfers        = 8
	// transferTimeout bounds the container side of a transfer.
	transferTimeout = 10 * time.Minute
)

var (
	// ErrTransferStorageUnavailable refuses a transfer whose copy cannot be stored.
	ErrTransferStorageUnavailable = errors.New("file copy storage is unavailable")
	// ErrSpoolUnavailable refuses a transfer when the portal cannot write its
	// spool directory (a read-only /tmp without an emptyDir mounted there).
	ErrSpoolUnavailable = errors.New("the portal cannot write its spool directory")
	// ErrTooManyTransfers refuses a transfer over maxTransfersPerUser or maxTransfers.
	ErrTooManyTransfers = errors.New("too many file transfers at once")
)

// transferKey is the object key of a transferred file's copy:
// transfers/<yyyy>/<mm>/<transfer-id>.
func transferKey(id string, at time.Time) string {
	at = at.UTC()
	return fmt.Sprintf("transfers/%04d/%02d/%s", at.Year(), int(at.Month()), id)
}

// FileRequest names one file of a regular container of a workload's pod.
type FileRequest struct {
	Cluster   string
	Namespace string
	Workload  domain.WorkloadRef
	Pod       string
	Container string
	Path      string
}

func (r FileRequest) validate() error {
	if r.Workload.Name == "" {
		return Invalid("name", "a workload is required")
	}
	if err := validateNames(r.Namespace, r.Workload); err != nil {
		return err
	}
	if !domain.ValidDNS1123Subdomain(r.Pod) {
		return Invalid("pod", "invalid pod name")
	}
	if !domain.ValidDNS1123Label(r.Container) {
		return Invalid("container", "choose a container")
	}
	if !domain.ValidFilePath(r.Path) {
		return Invalid("path", "must be an absolute path to a file, without . or .. parts")
	}
	return nil
}

func (r FileRequest) target() domain.Target {
	t := wlTarget(r.Cluster, r.Namespace, r.Workload)
	t.Pod, t.Container = r.Pod, r.Container
	return t
}

// FileDownload is a file read from a container, spooled on the portal's
// disk. Close removes the spool file.
type FileDownload struct {
	Name   string // the file's base name
	Size   int64
	SHA256 string
	file   *os.File
}

// Body reads the file from the start.
func (d *FileDownload) Body() io.Reader { return d.file }

func (d *FileDownload) Close() error {
	d.file.Close()
	return os.Remove(d.file.Name())
}

// FileTransferService copies single files out of and into containers. Every
// transfer is authorized, audited before it runs, and its file stored in
// TransferStore before the user receives it or the container does.
type FileTransferService struct {
	rootCtx  context.Context
	access   *AccessService
	kube     ClusterAccess
	store    TransferStore
	audit    *AuditService
	settings *SettingsService
	notify   *NotificationService
	clock    Clock
	logger   *zap.Logger
	spoolDir string

	mu     sync.Mutex
	active map[int64]int // running transfers per user
	total  int
}

// NewFileTransferService spools files in spoolDir ("" is the system's
// temporary directory).
func NewFileTransferService(rootCtx context.Context, access *AccessService, kube ClusterAccess, store TransferStore, audit *AuditService,
	settings *SettingsService, notify *NotificationService, clock Clock, logger *zap.Logger, spoolDir string) *FileTransferService {
	return &FileTransferService{
		rootCtx: rootCtx, access: access, kube: kube, store: store, audit: audit, settings: settings, notify: notify,
		clock: clock, logger: logger, spoolDir: spoolDir, active: map[int64]int{},
	}
}

// dir is the spool directory.
func (s *FileTransferService) dir() string {
	if s.spoolDir != "" {
		return s.spoolDir
	}
	return os.TempDir()
}

// CheckSpool reports whether a spool file can be created; transfers fail
// until it can.
func (s *FileTransferService) CheckSpool() error {
	f, err := os.CreateTemp(s.spoolDir, "tiphys-check-*")
	if err != nil {
		return fmt.Errorf("spool directory %s: %w", s.dir(), err)
	}
	f.Close()
	return os.Remove(f.Name())
}

// acquire counts a transfer of the user; release ends it.
func (s *FileTransferService) acquire(userID int64) (release func(), err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active[userID] >= maxTransfersPerUser || s.total >= maxTransfers {
		return nil, ErrTooManyTransfers
	}
	s.active[userID]++
	s.total++
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.total--
		if s.active[userID]--; s.active[userID] <= 0 {
			delete(s.active, userID)
		}
	}, nil
}

// transfer is one authorized transfer whose "started" event is stored.
type transfer struct {
	id       string
	key      string
	decision domain.Decision
	started  domain.AuditEvent
}

// start authorizes the action, checks the copy can be stored and records the
// "started" event; the transfer must not run otherwise.
func (s *FileTransferService) start(ctx context.Context, p Principal, req FileRequest, a domain.Action, eventType string) (transfer, error) {
	t := req.target()
	d, err := s.access.Authorize(ctx, p, t, a)
	if err != nil {
		return transfer{}, err
	}
	id := uuid.NewString()
	e := s.audit.Event(p, eventType)
	fillTarget(&e, t)
	e.Action = string(a)
	e.Environment = d.Environment
	e.BreakGlassID = d.BreakGlassID
	e.Details = map[string]any{"path": req.Path, "transferId": id}
	if err := s.store.Healthy(ctx); err != nil {
		s.logger.Error("file copy storage unhealthy, transfer refused", zap.Error(err))
		e.Result, e.Reason = domain.ResultFailed, "copy_storage_unavailable"
		s.audit.RecordBestEffort(ctx, e)
		monitoring.ActionsTotal.WithLabelValues(string(a), "failed").Inc()
		return transfer{}, ErrTransferStorageUnavailable
	}
	e.Result = domain.ResultAllowed
	stored, err := s.audit.Record(ctx, e)
	if err != nil {
		monitoring.ActionsTotal.WithLabelValues(string(a), "failed").Inc()
		return transfer{}, fmt.Errorf("audit event could not be written, action not run: %w", err)
	}
	return transfer{id: id, key: transferKey(id, s.clock.Now()), decision: d, started: stored}, nil
}

// outcome records how a transfer ended.
func (s *FileTransferService) outcome(tr transfer, result domain.AuditResult, reason string, details map[string]any) {
	e := tr.started
	e.ID, e.At = 0, time.Time{}
	e.Result, e.Reason = result, reason
	e.Details = map[string]any{"path": tr.started.Details["path"], "transferId": tr.id}
	for k, v := range details {
		e.Details[k] = v
	}
	s.audit.RecordBestEffort(s.rootCtx, e)
	monitoring.ActionsTotal.WithLabelValues(tr.started.Action, string(result)).Inc()
}

func (s *FileTransferService) retainUntil() time.Time {
	return s.clock.Now().Add(time.Duration(s.settings.Get().RetentionRecordingsDays) * 24 * time.Hour)
}

func (s *FileTransferService) limit() int64 {
	return int64(s.settings.Get().TransferMaxMB) << 20
}

// Download reads one file of a container into a spool file and stores its
// copy, then returns it for the caller to send; the caller closes it.
func (s *FileTransferService) Download(ctx context.Context, p Principal, req FileRequest) (*FileDownload, error) {
	if err := req.validate(); err != nil {
		return nil, err
	}
	release, err := s.acquire(p.User.ID)
	if err != nil {
		return nil, err
	}
	defer release()
	tr, err := s.start(ctx, p, req, domain.ActionFileDownload, domain.EventFileDownload)
	if err != nil {
		return nil, err
	}
	fail := func(reason string, err error) (*FileDownload, error) {
		s.outcome(tr, domain.ResultFailed, reason, nil)
		return nil, err
	}

	spool, err := os.CreateTemp(s.spoolDir, "tiphys-download-*")
	if err != nil {
		s.logger.Error("could not create a spool file", zap.String("dir", s.dir()), zap.Error(err))
		return fail("spool_failed", ErrSpoolUnavailable)
	}
	d := &FileDownload{Name: path.Base(req.Path), file: spool}
	h := sha256.New()
	kctx, cancel := context.WithTimeout(ctx, transferTimeout)
	kt := KubeWorkloadTarget{Cluster: req.Cluster, Namespace: req.Namespace, Workload: req.Workload}
	d.Size, err = s.kube.ReadFile(kctx, p.KubeActor(tr.decision.BreakGlassID), kt, req.Pod, req.Container, req.Path, s.limit(), io.MultiWriter(spool, h))
	cancel()
	if err != nil {
		d.Close()
		return fail(transferFailure(err), fileKubeErr(req.Cluster, err))
	}
	d.SHA256 = hex.EncodeToString(h.Sum(nil))
	if err := s.storeCopy(ctx, tr, spool, d.Size); err != nil {
		d.Close()
		return fail("copy_failed", err)
	}
	s.outcome(tr, domain.ResultSucceeded, "", map[string]any{"bytes": d.Size, "sha256": d.SHA256, "objectKey": tr.key})
	return d, nil
}

// FileUploaded is the result of an upload.
type FileUploaded struct {
	Size   int64
	SHA256 string
}

// Upload spools body (at most the transfer limit) while hashing it, stores
// its copy and then writes it to one file of a container. Without overwrite
// an existing file is refused.
func (s *FileTransferService) Upload(ctx context.Context, p Principal, req FileRequest, overwrite bool, body io.Reader) (FileUploaded, error) {
	if err := req.validate(); err != nil {
		return FileUploaded{}, err
	}
	release, err := s.acquire(p.User.ID)
	if err != nil {
		return FileUploaded{}, err
	}
	defer release()
	tr, err := s.start(ctx, p, req, domain.ActionFileUpload, domain.EventFileUpload)
	if err != nil {
		return FileUploaded{}, err
	}
	fail := func(reason string, err error) (FileUploaded, error) {
		s.outcome(tr, domain.ResultFailed, reason, nil)
		return FileUploaded{}, err
	}

	spool, err := os.CreateTemp(s.spoolDir, "tiphys-upload-*")
	if err != nil {
		s.logger.Error("could not create a spool file", zap.String("dir", s.dir()), zap.Error(err))
		return fail("spool_failed", ErrSpoolUnavailable)
	}
	defer func() {
		spool.Close()
		os.Remove(spool.Name())
	}()
	h := sha256.New()
	limit := s.limit()
	n, err := io.Copy(io.MultiWriter(spool, h), io.LimitReader(body, limit+1))
	switch {
	case err != nil:
		return fail("upload_interrupted", fmt.Errorf("read upload: %w", err))
	case n > limit:
		return fail(transferFailure(ErrFileTooLarge), ErrFileTooLarge)
	}
	up := FileUploaded{Size: n, SHA256: hex.EncodeToString(h.Sum(nil))}
	if err := s.storeCopy(ctx, tr, spool, n); err != nil {
		return fail("copy_failed", err)
	}

	kctx, cancel := context.WithTimeout(ctx, transferTimeout)
	defer cancel()
	kt := KubeWorkloadTarget{Cluster: req.Cluster, Namespace: req.Namespace, Workload: req.Workload}
	if err := s.kube.WriteFile(kctx, p.KubeActor(tr.decision.BreakGlassID), kt, req.Pod, req.Container, req.Path, n, overwrite, spool); err != nil {
		s.outcome(tr, domain.ResultFailed, transferFailure(err), map[string]any{"bytes": n, "sha256": up.SHA256, "objectKey": tr.key, "overwrite": overwrite})
		return FileUploaded{}, fileKubeErr(req.Cluster, err)
	}
	s.outcome(tr, domain.ResultSucceeded, "", map[string]any{"bytes": n, "sha256": up.SHA256, "objectKey": tr.key, "overwrite": overwrite})
	if isProd(tr.decision.Environment) {
		s.notify.Notify(NotificationMessage{
			Event: domain.NotifyFileUploadInProd, Title: "File uploaded in prod",
			Fields: []NotificationField{
				{"Who", p.User.Username}, {"Where", fmt.Sprintf("%s / %s / %s / %s", req.Cluster, req.Namespace, req.Pod, req.Container)},
				{"File", req.Path}, {"Environment", tr.decision.Environment}, {"Break-glass", boolText(tr.decision.BreakGlassID != nil)},
			},
			Link: s.notify.Link("/audit?eventType=" + url.QueryEscape(domain.EventFileUpload) + "&user=" + url.QueryEscape(p.User.Username)),
		})
	}
	return up, nil
}

// storeCopy writes the spool file from its start to TransferStore and leaves
// it rewound for the next reader.
func (s *FileTransferService) storeCopy(ctx context.Context, tr transfer, f *os.File, size int64) error {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("spool file: %w", err)
	}
	if err := s.store.PutTransfer(ctx, tr.key, f, size, s.retainUntil()); err != nil {
		return ErrTransferStorageUnavailable
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("spool file: %w", err)
	}
	return nil
}

// transferFailure is the audit reason of a failed transfer.
func transferFailure(err error) string {
	var fe *FileError
	switch {
	case errors.As(err, &fe):
		return fe.Reason
	case errors.Is(err, ErrFileTooLarge):
		return "too_large"
	}
	return err.Error()
}

func fileKubeErr(cluster string, err error) error {
	switch {
	case errors.Is(err, ErrProtectedNamespace), errors.Is(err, ErrPodNotInWorkload), errors.Is(err, ErrInvalidName), errors.Is(err, ErrNotFound),
		errors.Is(err, ErrFileTooLarge), errors.As(err, new(*FileError)), errors.Is(err, context.Canceled):
		return err
	}
	return &ClusterError{Cluster: cluster, Err: err}
}

// FileCopy is the stored copy of a transferred file; the caller closes Body.
type FileCopy struct {
	Name string
	Size int64
	Body io.ReadCloser
}

// OpenCopy audits the read and returns the stored copy of the file whose
// transfer the audit event eventID records (admins and auditors). Only the
// outcome events of transfers whose copy was stored carry its key: every
// download that succeeded, and every upload that got as far as the
// container, even if the container then refused it.
func (s *FileTransferService) OpenCopy(ctx context.Context, p Principal, eventID int64) (FileCopy, error) {
	if err := RequireRole(p, domain.RoleAdmin, domain.RoleAuditor); err != nil {
		return FileCopy{}, err
	}
	// Events are listed newest first, so this is the event itself if it exists.
	events, err := s.audit.Query(ctx, AuditFilter{BeforeID: eventID + 1, Limit: 1})
	if err != nil {
		return FileCopy{}, err
	}
	if len(events) == 0 || events[0].ID != eventID {
		return FileCopy{}, ErrNotFound
	}
	ev := events[0]
	key, _ := ev.Details["objectKey"].(string)
	filePath, _ := ev.Details["path"].(string)
	if (ev.EventType != domain.EventFileDownload && ev.EventType != domain.EventFileUpload) || key == "" {
		return FileCopy{}, ErrNotFound
	}

	e := s.audit.Event(p, domain.EventFileCopy)
	e.Cluster, e.Namespace, e.WorkloadKind, e.WorkloadName = ev.Cluster, ev.Namespace, ev.WorkloadKind, ev.WorkloadName
	e.Pod, e.Container, e.Environment = ev.Pod, ev.Container, ev.Environment
	e.Result = domain.ResultAllowed
	e.Details = map[string]any{"eventId": ev.ID, "transferUser": ev.Username, "path": filePath, "transferId": ev.Details["transferId"]}
	if _, err := s.audit.Record(ctx, e); err != nil {
		return FileCopy{}, err
	}
	body, err := s.store.OpenTransfer(ctx, key)
	if err != nil {
		return FileCopy{}, err
	}
	var size int64
	switch n := ev.Details["bytes"].(type) {
	case float64:
		size = int64(n)
	case int64:
		size = n
	}
	return FileCopy{Name: path.Base(filePath), Size: size, Body: body}, nil
}
