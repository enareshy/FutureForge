-- Sending a quote back after changes (the maker, after the Sales head sent it back): the maker's note to the Sales head, when and by whom it was sent
-- again, and what it had been sent back for and by whom (the rejection itself is cleared on the resend). A quote sent back again shows its new reason.
ALTER TABLE sales_quotes ADD COLUMN resend_note text NOT NULL DEFAULT '';
ALTER TABLE sales_quotes ADD COLUMN resent_at timestamptz;
ALTER TABLE sales_quotes ADD COLUMN resent_by bigint REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE sales_quotes ADD COLUMN rejected_for text NOT NULL DEFAULT '';
ALTER TABLE sales_quotes ADD COLUMN rejected_by bigint REFERENCES users(id) ON DELETE SET NULL;
