-- Reminders about a quote sent back (the Sales head reminds the person who made it to change it and send it again): when the last one went,
-- who sent it, and how many went since the quote was sent back. Sending the quote again starts the count over. Existing quotes have none.
ALTER TABLE sales_quotes ADD COLUMN last_reminded_at timestamptz;
ALTER TABLE sales_quotes ADD COLUMN last_reminded_by bigint REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE sales_quotes ADD COLUMN reminder_count integer NOT NULL DEFAULT 0;
