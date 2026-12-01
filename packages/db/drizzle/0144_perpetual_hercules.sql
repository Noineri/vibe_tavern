CREATE TABLE `provider_oauth_links` (
	`id` text PRIMARY KEY NOT NULL,
	`alias` text NOT NULL,
	`remote_instance_id` text NOT NULL,
	`local_account_id` text,
	`revoked_at` text,
	`background_consent_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `provider_oauth_registrations` (
	`id` text PRIMARY KEY NOT NULL,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`client_id` text NOT NULL,
	`email` text,
	`display_label` text NOT NULL,
	`signed_out_at` text,
	`background_consent_at` text,
	`welcome_acknowledged_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_provider_oauth_registration_identity` ON `provider_oauth_registrations` (`issuer`,`subject`,`client_id`);--> statement-breakpoint
ALTER TABLE `provider_profiles` ADD `auth_kind` text DEFAULT 'api_key' NOT NULL;--> statement-breakpoint
ALTER TABLE `provider_profiles` ADD `oauth_account_id` text;--> statement-breakpoint
ALTER TABLE `provider_profiles` ADD `oauth_link_id` text;