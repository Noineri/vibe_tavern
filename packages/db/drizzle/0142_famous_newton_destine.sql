ALTER TABLE `ui_settings` ADD `model_catalog_auto_refresh` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `ui_settings` ADD `model_catalog_use_proxy` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `ui_settings` ADD `reasoning_effort_fallback_direction` text DEFAULT 'higher' NOT NULL;