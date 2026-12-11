ALTER TABLE vaults ADD COLUMN owner_slot TEXT;

UPDATE vaults SET owner_slot = (
  SELECT d.slot FROM device_slots d WHERE d.vault_id = vaults.id AND d.evicted_at IS NULL
  ORDER BY d.created_at ASC, d.slot ASC LIMIT 1
) WHERE owner_slot IS NULL;
