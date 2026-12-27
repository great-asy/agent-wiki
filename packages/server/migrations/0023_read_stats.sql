-- 0023_read_stats: who read which page on which UTC day, and daily counts (§18.6, D54).
--
-- `page_readers` is the only place that ties a person to a page they read: one
-- row per page, UTC day and signed-in reader, kept 30 days after its day
-- (§18.4), then deleted. `reads` counts that person's counted reads that day.
-- `last_at` is the time of their last counted read, kept only so the write path
-- can tell whether 30 minutes have passed (the repeat rule, which wins over the
-- day boundary: D54); it is always on the row's own day. Nothing else about
-- when someone read is stored. Co-reading for related pages (§13.4) is worked
-- out from these rows: the same user on two pages, on finished days at most 6
-- apart.
--
-- `page_reads` holds one row per page and UTC day, folded from `page_readers`
-- hourly and kept as long as the page. It names nobody. A day appears only
-- once someone read the page, so `readers` is at least 1.
--
-- `day` is the UTC day number: floor(ms since the epoch / 86 400 000), so
-- 2026-12-26 is 20813. Windows are plain integer ranges on both engines.
-- Both tables name the page, so purging a page deletes its rows (§18.4).
-- No API returns a row of `page_readers` (hard rule 9, D54).

CREATE TABLE page_readers (
  page_id  TEXT NOT NULL REFERENCES pages (id),
  day      INTEGER NOT NULL CHECK (day >= 0),
  user_id  TEXT NOT NULL REFERENCES users (id),
  reads    INTEGER NOT NULL CHECK (reads >= 1),
  last_at  BIGINT NOT NULL CHECK (last_at >= 0),
  CHECK (last_at / 86400000 = day),
  PRIMARY KEY (page_id, day, user_id)
);
-- Co-reading: the other pages a user read around the same days, from the
-- index alone (the 7-day self-join needs user, day and page). Also serves the
-- user foreign key.
CREATE INDEX page_readers_user ON page_readers (user_id, day, page_id);
-- Retention: rows past their 30 days, oldest first.
CREATE INDEX page_readers_day ON page_readers (day);

CREATE TABLE page_reads (
  page_id  TEXT NOT NULL REFERENCES pages (id),
  day      INTEGER NOT NULL CHECK (day >= 0),
  readers  INTEGER NOT NULL CHECK (readers >= 1),
  reads    INTEGER NOT NULL CHECK (reads >= readers),
  PRIMARY KEY (page_id, day)
);
