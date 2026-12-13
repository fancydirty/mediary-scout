-- The opaque key of the first explicit cinema assignment. Legacy groups
-- keep their original slot-claim behavior until their host upgrades.
ALTER TABLE vaults ADD COLUMN cinema_ek TEXT;
