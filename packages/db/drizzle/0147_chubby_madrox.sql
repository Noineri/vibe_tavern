CREATE TABLE `openrouter_requests` (
	`request_id` text PRIMARY KEY NOT NULL,
	`provider_profile_id` text NOT NULL,
	`key_revision` text NOT NULL,
	`chat_id` text,
	`branch_id` text,
	`purpose` text NOT NULL,
	`sent_at` text NOT NULL,
	`free_attempt` integer NOT NULL,
	`generation_id` text,
	`provider` text,
	`service_tier` text,
	`endpoint_tag` text,
	`cost` text,
	`input_tokens` integer,
	`cache_read_tokens` integer,
	`cache_write_tokens` integer,
	`first_response_at` integer,
	`pin_mismatch` integer,
	FOREIGN KEY (`chat_id`) REFERENCES `chats`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`branch_id`) REFERENCES `chat_branches`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_openrouter_requests_generation_id` ON `openrouter_requests` (`generation_id`);--> statement-breakpoint
CREATE INDEX `idx_openrouter_requests_chat_id` ON `openrouter_requests` (`chat_id`);--> statement-breakpoint
CREATE INDEX `idx_openrouter_requests_free_attempts` ON `openrouter_requests` (`provider_profile_id`,`key_revision`,`sent_at`);--> statement-breakpoint
-- drizzle-kit does not generate triggers; chat deletion must retain only today's anonymous free attempts.
CREATE TRIGGER `openrouter_requests_chat_delete` BEFORE DELETE ON `chats` BEGIN
  DELETE FROM `openrouter_requests` WHERE `chat_id` = OLD.`id` AND (`free_attempt` = 0 OR date(`sent_at`) IS NOT date('now'));
  UPDATE `openrouter_requests` SET `chat_id` = NULL, `branch_id` = NULL, `generation_id` = NULL, `provider` = NULL, `service_tier` = NULL, `endpoint_tag` = NULL, `cost` = NULL, `input_tokens` = NULL, `cache_read_tokens` = NULL, `cache_write_tokens` = NULL, `first_response_at` = NULL, `pin_mismatch` = NULL, `purpose` = '', `sent_at` = date(`sent_at`) WHERE `chat_id` = OLD.`id`;
END;
