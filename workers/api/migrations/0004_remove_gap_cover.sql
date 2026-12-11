-- Gap cover was removed from the protocol (8 Dec 2026): no premium, cover reservation or claim exists any more.
ALTER TABLE quotes DROP COLUMN cover;
ALTER TABLE positions DROP COLUMN premium;
ALTER TABLE positions DROP COLUMN max_benefit;
ALTER TABLE positions DROP COLUMN cover_claim;
ALTER TABLE positions DROP COLUMN cover_status;
ALTER TABLE positions DROP COLUMN cover_note;
DELETE FROM ledger_entries WHERE kind IN ('cover-premium', 'cover-claim');
DELETE FROM chain_events WHERE contract IN ('coverVault', 'hlCoverVault');
DELETE FROM indexer_cursors WHERE contract IN ('coverVault', 'hlCoverVault');
DELETE FROM decisions WHERE kind = 'claim-retry' OR (kind = 'tx' AND detail_json LIKE '%"fn":"payClaim"%');
