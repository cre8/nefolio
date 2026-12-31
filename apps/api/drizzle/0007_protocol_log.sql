CREATE TABLE `protocol_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`log_id` text NOT NULL,
	`action` text NOT NULL,
	`data` text NOT NULL,
	`size` integer NOT NULL,
	`failure` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `protocol_log_user_id` ON `protocol_log` (`user_id`,`log_id`);--> statement-breakpoint
CREATE INDEX `protocol_log_created_at` ON `protocol_log` (`created_at`);