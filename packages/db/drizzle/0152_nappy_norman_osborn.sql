CREATE TABLE `openrouter_cache_fingerprint_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`secret` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `openrouter_cache_latest_observations` (
	`branch_id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL,
	`request_id` text NOT NULL,
	`purpose` text NOT NULL,
	`warm_kind` text,
	`model` text NOT NULL,
	`provider_profile_id` text NOT NULL,
	`key_revision` text NOT NULL,
	`route_tag` text,
	`sent_at` integer NOT NULL,
	`completed_at` integer NOT NULL,
	`ok` integer NOT NULL,
	`input_tokens` integer,
	`cache_read_tokens` integer,
	`provider` text,
	`service_tier` text,
	`pin_mismatch` integer,
	`fingerprint_json` text NOT NULL,
	FOREIGN KEY (`branch_id`) REFERENCES `chat_branches`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`chat_id`) REFERENCES `chats`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_openrouter_cache_latest_chat_id` ON `openrouter_cache_latest_observations` (`chat_id`);--> statement-breakpoint
CREATE TABLE `openrouter_cache_pair_observations` (
	`request_id` text PRIMARY KEY NOT NULL,
	`pool_key` text NOT NULL,
	`elapsed_band` text NOT NULL,
	`gap_ms` integer NOT NULL,
	`hit` integer NOT NULL,
	`cached_tokens` integer NOT NULL,
	`input_tokens` integer NOT NULL,
	`observed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_openrouter_cache_pairs_pool` ON `openrouter_cache_pair_observations` (`pool_key`,`observed_at`);