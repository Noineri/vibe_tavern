ALTER TABLE `provider_profiles` ADD `key_revision` text DEFAULT 'rev_legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE `provider_profiles` ADD `openrouter_model_preferences_json` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
UPDATE `provider_profiles` SET `key_revision` = lower(hex(randomblob(16))) WHERE `key_revision` = 'rev_legacy';