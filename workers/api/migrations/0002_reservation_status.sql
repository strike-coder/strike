-- Tracks the STRIKE engine-fee reservation after settlement so a failed consume or release is retried.
ALTER TABLE positions ADD COLUMN reservation_status TEXT;
ALTER TABLE positions ADD COLUMN strike_used REAL;
