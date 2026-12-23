-- Which CottKart API a tenant's store speaks: '2.1' (docs/ondc-api-v2.yaml in the CloudKart repo, the real one)
-- or '2' (our own docs/COTTKART_ONDC_INTEGRATION_API.md, which the test fake speaks).
ALTER TABLE tenant_ondc_config ADD COLUMN cottkart_contract VARCHAR(8) NOT NULL DEFAULT '2.1';
-- 2.1 event ids are up to 191 characters, and one event can become two of ours (":invoice", ":refund")
ALTER TABLE cottkart_events MODIFY event_id VARCHAR(200) NOT NULL;
