-- Coordinate proactive credential renewal with foreground collections.
ALTER TABLE ea_direct_connections ADD COLUMN renewal_lease TEXT;
ALTER TABLE ea_direct_connections ADD COLUMN renewal_until TEXT;
ALTER TABLE ea_direct_connections ADD COLUMN next_renewal_at TEXT;
ALTER TABLE ea_direct_connections ADD COLUMN renewal_error_code TEXT;
CREATE INDEX ea_direct_renewal_due ON ea_direct_connections(status,next_renewal_at);
INSERT INTO schema_migrations(version,name) VALUES(57,'ea_connection_renewal');
