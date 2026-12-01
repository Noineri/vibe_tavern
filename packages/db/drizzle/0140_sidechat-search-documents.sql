CREATE TABLE `sidechat_search_documents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`message_id` text NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `experience_copilot_messages`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sidechat_search_documents_message_id_unique` ON `sidechat_search_documents` (`message_id`);