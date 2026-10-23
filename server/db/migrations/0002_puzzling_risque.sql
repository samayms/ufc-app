CREATE TABLE `fight_notification_arms` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`bout_id` text NOT NULL,
	`subscription_id` integer NOT NULL,
	`created_at` text DEFAULT (current_timestamp) NOT NULL,
	FOREIGN KEY (`bout_id`) REFERENCES `bouts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`subscription_id`) REFERENCES `push_subscriptions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `fight_notification_arms_bout_id_idx` ON `fight_notification_arms` (`bout_id`);--> statement-breakpoint
CREATE INDEX `fight_notification_arms_subscription_id_idx` ON `fight_notification_arms` (`subscription_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `fight_notification_arms_bout_subscription_unique` ON `fight_notification_arms` (`bout_id`,`subscription_id`);--> statement-breakpoint
CREATE TABLE `push_subscriptions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`created_at` text DEFAULT (current_timestamp) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_subscriptions_endpoint_unique` ON `push_subscriptions` (`endpoint`);