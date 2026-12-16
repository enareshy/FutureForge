-- D6: the procurement path. A delivery on an order can be shipped (in transit): when, with which carrier, and when it is expected. Planning counts a shipped
-- delivery as supply on its expected date. Nothing else is new: requisitions, receipts, inspections, returns and invoices already exist.
ALTER TABLE proc_order_schedules ADD COLUMN IF NOT EXISTS shipped_at timestamptz;
ALTER TABLE proc_order_schedules ADD COLUMN IF NOT EXISTS carrier TEXT NOT NULL DEFAULT '';
ALTER TABLE proc_order_schedules ADD COLUMN IF NOT EXISTS tracking_ref TEXT NOT NULL DEFAULT '';
ALTER TABLE proc_order_schedules ADD COLUMN IF NOT EXISTS expected_on TEXT;
ALTER TABLE proc_order_schedules ADD COLUMN IF NOT EXISTS shipped_by bigint REFERENCES users(id) ON DELETE SET NULL;
