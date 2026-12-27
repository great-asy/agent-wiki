-- 0023_read_stats: who read which page on which UTC day, and daily counts (§18.6, D54).
--
-- `page_readers` is the only place that ties a person to a page they read: one
-- row per page, UTC day and signed-in reader, and nothing else. A person counts
-- at most once per page per UTC day (D54): the primary key is the whole rule,
-- so the row stores no time of day and no per-row count. Co-reading for
-- related pages (§13.4) is worked out from these rows: the same user on two
-- pages, on finished days at most 6 apart.
--
-- `page_reads` holds one row per page and UTC day, folded from `page_readers`
-- hourly. It names nobody. `readers` is that
-- day's number of people, which is also that day's reads, since each person
-- counts once a day; a second column would always be equal, so there is none.
-- A window's reads (reader-days) are the sum of its days' `readers`; its
-- distinct readers come from `page_readers`. A day appears only once someone
-- read the page, so `readers` is at least 1.
--
-- Both tables keep only what a window can show: the 30 days ending at
-- `through`, plus the fold's lag (`through` is the day before yesterday until
-- yesterday has been folded). The hourly cleanup deletes rows of both once
-- `day` < today − 31, and never a day the window ending at `through` still
-- covers (§18.4, D54).
--
-- `day` is the UTC day number: floor(ms since the epoch / 86 400 000), so
-- 2026-12-26 is 20813. Windows are plain integer ranges on both engines.
-- Both tables name the page, so purging a page deletes its rows (§18.4).
-- No API returns a row of `page_readers` (hard rule 9, D54).

CREATE TABLE page_readers (
  page_id  TEXT NOT NULL REFERENCES pages (id),
  day      INTEGER NOT NULL CHECK (day >= 0),
  user_id  TEXT NOT NULL REFERENCES users (id),
  PRIMARY KEY (page_id, day, user_id)
);
-- Co-reading: the other pages a user read around the same days, from the
-- index alone (the 7-day self-join needs user, day and page). Also serves the
-- user foreign key.
CREATE INDEX page_readers_user ON page_readers (user_id, day, page_id);
-- Retention: rows before the cutoff day (§18.4).
CREATE INDEX page_readers_day ON page_readers (day);

CREATE TABLE page_reads (
  page_id  TEXT NOT NULL REFERENCES pages (id),
  day      INTEGER NOT NULL CHECK (day >= 0),
  readers  INTEGER NOT NULL CHECK (readers >= 1),
  PRIMARY KEY (page_id, day)
);
-- Retention, as for `page_readers`: the primary key starts with the page.
CREATE INDEX page_reads_day ON page_reads (day);
