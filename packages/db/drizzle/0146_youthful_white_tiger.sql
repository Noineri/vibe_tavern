ALTER TABLE `character_versions` ADD `content_json` text;--> statement-breakpoint
ALTER TABLE `characters` ADD `st_original_json` text;--> statement-breakpoint
ALTER TABLE `chat_summaries` ADD `content` text;