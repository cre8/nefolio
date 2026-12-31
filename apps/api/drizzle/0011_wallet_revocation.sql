CREATE TABLE `attestation_status` (
	`list` integer NOT NULL,
	`idx` integer NOT NULL,
	`user_id` text,
	`expires_at` integer NOT NULL,
	`revoked` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`list`, `idx`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `attestation_status_user_id` ON `attestation_status` (`user_id`,`revoked`);--> statement-breakpoint
CREATE INDEX `attestation_status_revoked` ON `attestation_status` (`list`,`idx`) WHERE revoked = 1;--> statement-breakpoint
ALTER TABLE `user` ADD `wallet_revoked_at` integer;--> statement-breakpoint
CREATE INDEX `user_wallet_revoked_at` ON `user` (`wallet_revoked_at`) WHERE wallet_revoked_at is not null;