// ---------------------------------------------------------------------------
// Add restore metadata to pbs_backups. Restore runs store the canonical
// snapshot ID (vm:<numeric backup-id>:<backup-time epoch>) in backup_id and
// the target VMID allocated at execution time in target_vmid; backup/prune
// runs leave these NULL. No backfill needed — restore is new and no
// existing runs carry these fields.
// ---------------------------------------------------------------------------
export const pbsBackupRestoreMigration = `
ALTER TABLE pbs_backups ADD COLUMN IF NOT EXISTS backup_id TEXT;
ALTER TABLE pbs_backups ADD COLUMN IF NOT EXISTS restore_name TEXT;
ALTER TABLE pbs_backups ADD COLUMN IF NOT EXISTS target_vmid INTEGER;
`;
