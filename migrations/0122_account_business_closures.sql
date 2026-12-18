-- Explicitly confirmed closures preserve restaurant records; they do not cancel store subscriptions.
CREATE TABLE account_business_closures (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES account_deletion_requests(id) ON DELETE RESTRICT,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE RESTRICT,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  business_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested', 'withdrawn', 'closed')),
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  records_confirmed_at INTEGER,
  closed_at INTEGER,
  closed_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  CHECK ((status = 'closed' AND records_confirmed_at IS NOT NULL AND closed_at IS NOT NULL AND closed_by IS NOT NULL)
    OR (status != 'closed' AND records_confirmed_at IS NULL AND closed_at IS NULL AND closed_by IS NULL))
);
CREATE UNIQUE INDEX idx_account_business_closure_open
  ON account_business_closures(business_id) WHERE status IN ('requested', 'closed');
CREATE INDEX idx_account_business_closure_business_status
  ON account_business_closures(business_id, status);
CREATE INDEX idx_account_business_closure_request
  ON account_business_closures(request_id, id);
CREATE INDEX idx_account_business_closure_owner
  ON account_business_closures(owner_user_id, status, business_id);

-- Store refreshes must not reopen a restaurant closed through this workflow.
CREATE TRIGGER account_closure_block_business_reactivation
BEFORE UPDATE OF status ON businesses
WHEN COALESCE(NEW.status, 'active') != 'canceled'
  AND EXISTS (SELECT 1 FROM account_business_closures WHERE business_id = OLD.id AND status = 'closed')
BEGIN SELECT RAISE(ABORT, 'Closed restaurant cannot be reactivated'); END;

CREATE TRIGGER account_closure_block_trial_reactivation
BEFORE UPDATE OF status ON business_trials
WHEN NEW.status != 'canceled'
  AND EXISTS (SELECT 1 FROM account_business_closures WHERE business_id = OLD.business_id AND status = 'closed')
BEGIN SELECT RAISE(ABORT, 'Closed restaurant billing access cannot be reactivated'); END;

CREATE TRIGGER account_closure_block_trial_insert
BEFORE INSERT ON business_trials
WHEN NEW.status != 'canceled'
  AND EXISTS (SELECT 1 FROM account_business_closures WHERE business_id = NEW.business_id AND status = 'closed')
BEGIN SELECT RAISE(ABORT, 'Closed restaurant billing access cannot be reactivated'); END;
