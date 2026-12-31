-- "Pending: 2 of 4": repairs that Work Orders is still preparing (DispatchRpc.proposalCard). Not a booking: it holds no crew time, no name, no price.
CREATE TABLE repair_cards (
  id TEXT PRIMARY KEY,                  -- the Work Orders proposal id (RP-XXXXXX)
  workspace_id TEXT NOT NULL,
  job_number TEXT NOT NULL,
  done INTEGER NOT NULL CHECK (done BETWEEN 0 AND 4),
  open_json TEXT NOT NULL,              -- which of contract, labor, material, day are open
  date TEXT,                            -- the day looked at; NULL = none yet
  updated_at TEXT NOT NULL
);
