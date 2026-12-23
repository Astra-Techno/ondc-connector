-- A store reaches live buyer apps only when this is 1: its catalog goes out on /search and catalog updates,
-- and new orders are taken. Off, CottKart sync, webhooks, orders already placed and certification runs still work.
ALTER TABLE tenants ADD COLUMN ondc_live TINYINT(1) NOT NULL DEFAULT 0;
