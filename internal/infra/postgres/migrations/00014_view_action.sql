-- +goose Up
-- The view action (workloads, pods and their status, CronJobs, traffic; no
-- logs). Grants and requests only: time windows never limit it. Only widens
-- the allowed actions, so the previous release keeps working while both run.
ALTER TABLE grants DROP CONSTRAINT grants_actions;
ALTER TABLE grants ADD CONSTRAINT grants_actions CHECK (
    cardinality(actions) > 0 AND actions <@ ARRAY['view', 'logs', 'exec', 'restart', 'run-job', 'sync', 'rollback']::text[]
);
ALTER TABLE access_requests DROP CONSTRAINT access_requests_actions;
ALTER TABLE access_requests ADD CONSTRAINT access_requests_actions CHECK (
    cardinality(actions) > 0 AND actions <@ ARRAY['view', 'logs', 'exec', 'restart', 'run-job', 'sync', 'rollback']::text[]
);

-- +goose Down
-- Fails while any row still holds view; remove it from those rows first.
ALTER TABLE grants DROP CONSTRAINT grants_actions;
ALTER TABLE grants ADD CONSTRAINT grants_actions CHECK (
    cardinality(actions) > 0 AND actions <@ ARRAY['logs', 'exec', 'restart', 'run-job', 'sync', 'rollback']::text[]
);
ALTER TABLE access_requests DROP CONSTRAINT access_requests_actions;
ALTER TABLE access_requests ADD CONSTRAINT access_requests_actions CHECK (
    cardinality(actions) > 0 AND actions <@ ARRAY['logs', 'exec', 'restart', 'run-job', 'sync', 'rollback']::text[]
);
