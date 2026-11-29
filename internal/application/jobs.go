package application

import (
	"context"
	"time"

	"go.uber.org/zap"

	"tiphys/internal/domain"
)

// MaintenanceService runs the nightly jobs: audit retention (under the
// retention database role) and expiry of old pending requests, and every few
// minutes the cleanup of exec sessions left open by a crash or a failed start. Recording retention is enforced by
// Object Lock periods and the bucket lifecycle rule, not by the portal.
type MaintenanceService struct {
	store     Store
	retention AuditRetention
	requests  *AccessRequestService
	settings  *SettingsService
	audit     *AuditService
	exec      *ExecService
	clock     Clock
	logger    *zap.Logger
}

func NewMaintenanceService(store Store, retention AuditRetention, requests *AccessRequestService, settings *SettingsService, audit *AuditService, exec *ExecService, clock Clock, logger *zap.Logger) *MaintenanceService {
	return &MaintenanceService{store: store, retention: retention, requests: requests, settings: settings, audit: audit, exec: exec, clock: clock, logger: logger}
}

// staleSessionGrace is added to the maximum session length before an open
// session that no process holds is closed.
const staleSessionGrace = 5 * time.Minute

// staleSessionEvery is how often StaleSessions runs.
const staleSessionEvery = 5 * time.Minute

// StaleSessions closes exec sessions that are open in the database but held
// by no portal process and older than the maximum session length, which no
// live session can outlive. Sessions this process holds are skipped: they
// keep the limit they started with, which may be higher than the current one.
func (s *MaintenanceService) StaleSessions(ctx context.Context) {
	now := s.clock.Now()
	maxLen := time.Duration(s.settings.Get().ExecMaxSessionMinutes) * time.Minute
	n, err := s.store.Repos().ExecSessions.EndStale(ctx, now.Add(-maxLen-staleSessionGrace), now, s.exec.LiveIDs())
	if err != nil {
		s.logger.Error("failed to close stale exec sessions", zap.Error(err))
		return
	}
	if n > 0 {
		s.logger.Warn("closed exec sessions no portal process holds", zap.Int64("count", n))
	}
}

// RunOnce executes every job once.
func (s *MaintenanceService) RunOnce(ctx context.Context) {
	if n, err := s.requests.ExpireOld(ctx); err != nil {
		s.logger.Error("failed to expire old access requests", zap.Error(err))
	} else if n > 0 {
		s.logger.Info("expired old access requests", zap.Int64("count", n))
	}
	if s.retention != nil {
		days := s.settings.Get().RetentionAuditDays
		cutoff := s.clock.Now().Add(-time.Duration(days) * 24 * time.Hour)
		n, err := s.retention.DeleteAuditBefore(ctx, cutoff)
		if err != nil {
			s.logger.Error("audit retention job failed", zap.Error(err))
		} else if n > 0 {
			e := s.audit.SystemEvent(domain.EventAdminChange)
			e.Result = domain.ResultSucceeded
			e.Details = map[string]any{"entity": "audit_events", "operation": "retention_delete", "deleted": n, "before": cutoff}
			s.audit.RecordBestEffort(ctx, e)
		}
	}
}

// Run executes the jobs shortly after start and then daily until ctx is done.
func (s *MaintenanceService) Run(ctx context.Context) {
	timer := time.NewTimer(time.Minute)
	defer timer.Stop()
	stale := time.NewTicker(staleSessionEvery)
	defer stale.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			s.RunOnce(ctx)
			timer.Reset(24 * time.Hour)
		case <-stale.C:
			s.StaleSessions(ctx)
		}
	}
}
