ALTER TABLE `characters` DROP COLUMN `content_hash`;--> statement-breakpoint
ALTER TABLE `characters` DROP COLUMN `has_file_on_disk`;--> statement-breakpoint
ALTER TABLE `chat_summaries` DROP COLUMN `content_hash`;--> statement-breakpoint
ALTER TABLE `lore_entries` DROP COLUMN `content_hash`;--> statement-breakpoint
ALTER TABLE `lore_entries` DROP COLUMN `has_file_on_disk`;--> statement-breakpoint
ALTER TABLE `lorebooks` DROP COLUMN `content_hash`;--> statement-breakpoint
ALTER TABLE `lorebooks` DROP COLUMN `has_file_on_disk`;--> statement-breakpoint
ALTER TABLE `personas` DROP COLUMN `content_hash`;--> statement-breakpoint
ALTER TABLE `personas` DROP COLUMN `has_file_on_disk`;--> statement-breakpoint
ALTER TABLE `prompt_presets` DROP COLUMN `content_hash`;--> statement-breakpoint
ALTER TABLE `prompt_presets` DROP COLUMN `has_file_on_disk`;--> statement-breakpoint
ALTER TABLE `scripts` DROP COLUMN `content_hash`;--> statement-breakpoint
ALTER TABLE `scripts` DROP COLUMN `has_file_on_disk`;