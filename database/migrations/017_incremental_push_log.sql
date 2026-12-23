-- The incremental catalog push writes a sync_logs row too. Its own type: 'catalog' is how the sync from CottKart finds its last run.
ALTER TABLE sync_logs MODIFY sync_type ENUM('catalog','inventory','order','vendor','category','settlement','incremental_push') NULL;
