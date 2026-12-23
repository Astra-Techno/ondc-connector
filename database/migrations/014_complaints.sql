-- "complaint_callback": on_issue and the like, sent until the buyer app answers. Text, so a new kind needs no migration.
ALTER TABLE cottkart_outbox MODIFY COLUMN kind VARCHAR(40) NOT NULL;

-- An issue id is unique per tenant, as it is for CottKart: one tenant can't block or overwrite another.
ALTER TABLE issue_grievances DROP INDEX issue_id, ADD UNIQUE KEY uq_issue (tenant_id, issue_id);
