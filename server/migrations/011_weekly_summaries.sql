-- Weekly Discord summaries already sent, so a restart never posts one twice.
CREATE TABLE weekly_summaries (
  house_id INTEGER NOT NULL,
  week_end INTEGER NOT NULL,   -- the Monday 08:00 UTC it was due
  sent_at  INTEGER NOT NULL,
  PRIMARY KEY (house_id, week_end)
) STRICT, WITHOUT ROWID;
