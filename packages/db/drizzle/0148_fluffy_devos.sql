ALTER TABLE `openrouter_requests` ADD `cache_policy` text;--> statement-breakpoint
ALTER TABLE `openrouter_requests` ADD `cache_request_ttl` text;--> statement-breakpoint
ALTER TABLE `openrouter_requests` ADD `cache_prefix_identity` text;--> statement-breakpoint
ALTER TABLE `openrouter_requests` ADD `cache_route_tag` text;--> statement-breakpoint
ALTER TABLE `openrouter_requests` ADD `cache_model` text;--> statement-breakpoint
DROP TRIGGER `openrouter_requests_chat_delete`;--> statement-breakpoint
CREATE TRIGGER `openrouter_requests_chat_delete` BEFORE DELETE ON `chats` BEGIN
  DELETE FROM `openrouter_requests` WHERE `chat_id` = OLD.`id` AND (`free_attempt` = 0 OR date(`sent_at`) IS NOT date('now'));
  UPDATE `openrouter_requests` SET `chat_id` = NULL, `branch_id` = NULL, `generation_id` = NULL, `provider` = NULL, `service_tier` = NULL, `endpoint_tag` = NULL, `cost` = NULL, `input_tokens` = NULL, `cache_read_tokens` = NULL, `cache_write_tokens` = NULL, `cache_policy` = NULL, `cache_request_ttl` = NULL, `cache_prefix_identity` = NULL, `cache_route_tag` = NULL, `cache_model` = NULL, `first_response_at` = NULL, `pin_mismatch` = NULL, `purpose` = '', `sent_at` = date(`sent_at`) WHERE `chat_id` = OLD.`id`;
END;
