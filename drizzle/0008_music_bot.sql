-- Shared music queue for a voice room, driven by the Music Bot text channel (worker/music.ts).
CREATE TABLE `music` (
	`channel` text PRIMARY KEY NOT NULL,
	`queue` text DEFAULT '[]' NOT NULL,
	`started` integer DEFAULT 0 NOT NULL,
	`paused` integer,
	`version` integer DEFAULT 0 NOT NULL
);
