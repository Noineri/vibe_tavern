ALTER TABLE `ui_settings` ADD `auto_backups_enabled` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `ui_settings` ADD `auto_backup_keep_count` integer DEFAULT 5 NOT NULL;