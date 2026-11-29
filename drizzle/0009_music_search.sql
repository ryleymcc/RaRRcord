-- Day-long cache of YouTube searches for the music bot's /play suggestions (worker/ra.ts cachedSearch).
CREATE TABLE `music_search` (
	`query` text PRIMARY KEY NOT NULL,
	`results` text NOT NULL,
	`expires` integer NOT NULL
);
