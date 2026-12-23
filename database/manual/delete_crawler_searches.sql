-- Run by hand, after a backup, before the first start with migration 001. Repeat until 0 rows are affected.
DELETE FROM ondc_transactions WHERE action = 'search' AND bap_id LIKE '%gcr.ondc.org' LIMIT 50000;
