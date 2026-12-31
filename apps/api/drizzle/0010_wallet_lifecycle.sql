CREATE TABLE `background_task` (
	`type` text NOT NULL,
	`id` text NOT NULL,
	`user_id` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer,
	`issued_at` integer,
	PRIMARY KEY(`user_id`, `type`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `push_subscription` (
	`id` text NOT NULL,
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`data` text NOT NULL,
	`created_at` integer NOT NULL,
	`pending` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `user` ADD `last_used_at` integer;--> statement-breakpoint
ALTER TABLE `user` ADD `abandoned_at` integer;--> statement-breakpoint
-- Nobody knows when wallets from before were last used, so they count from now on and not as abandoned
UPDATE `user` SET `last_used_at` = unixepoch() * 1000;
