-- Part cancels and returns: the on_update a buyer app must get is stored with the change, so a crash or a silent
-- buyer app can't lose it. Uses the same retry columns as 011.
ALTER TABLE ondc_order_events ADD COLUMN callback_message JSON NULL
  COMMENT 'order = the on_update to send (without it the message is built from the order), message_id = of the request it answers, before = the order before a part cancel';
