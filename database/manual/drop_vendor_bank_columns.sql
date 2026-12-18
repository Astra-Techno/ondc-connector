-- Run by hand, after a backup. CottKart pays vendors; the connector must not keep bank details.
ALTER TABLE vendors DROP COLUMN bank_account, DROP COLUMN bank_ifsc;
