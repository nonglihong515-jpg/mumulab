CREATE TABLE `render_quota` (
	`id` text PRIMARY KEY NOT NULL,
	`visitor` text NOT NULL,
	`network` text NOT NULL,
	`started` integer NOT NULL,
	`expires` integer NOT NULL
);
