"""Additive SQLite storage for Netter analytics."""

import json
import sqlite3

from analytics_time import DEFAULT_SETTINGS


RAW_DAYS = 7
SCHEMA = """
CREATE INDEX IF NOT EXISTS analytics_app_name ON applications(name, minute);
CREATE TABLE IF NOT EXISTS analytics_samples (
    scope TEXT NOT NULL, name TEXT NOT NULL, stamp REAL NOT NULL,
    seconds REAL NOT NULL, rx INTEGER NOT NULL, tx INTEGER NOT NULL,
    PRIMARY KEY (scope, name, stamp)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS analytics_samples_time ON analytics_samples(stamp);
CREATE TABLE IF NOT EXISTS analytics_interfaces (
    name TEXT NOT NULL, minute INTEGER NOT NULL,
    rx INTEGER NOT NULL, tx INTEGER NOT NULL, seconds REAL NOT NULL,
    peak_rx REAL NOT NULL, peak_tx REAL NOT NULL,
    PRIMARY KEY (name, minute)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS analytics_interfaces_time ON analytics_interfaces(minute);
CREATE TABLE IF NOT EXISTS analytics_app_coverage (
    minute INTEGER PRIMARY KEY, seconds REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS analytics_settings (
    id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL
);
"""


def init(db):
    db.execute("PRAGMA journal_mode = WAL")
    db.executescript(SCHEMA)


def delta(current, previous):
    """Discard a reset or wrap interval when the lost bytes cannot be recovered."""
    if previous is None or any(new < old for new, old in zip(current, previous)):
        return None
    return tuple(new - old for new, old in zip(current, previous))


def record(db, stamp, seconds, interfaces, system, app_frame):
    system_recorded = False
    if system is not None:
        system_recorded = db.execute("INSERT OR IGNORE INTO analytics_samples VALUES (?, ?, ?, ?, ?, ?)",
                                     ("system", "", stamp, seconds, *system)).rowcount > 0
    for name, (rx, tx) in interfaces.items():
        accepted = db.execute("INSERT OR IGNORE INTO analytics_samples VALUES (?, ?, ?, ?, ?, ?)",
                              ("interface", name, stamp, seconds, rx, tx)).rowcount
        if accepted:
            db.execute("""
                INSERT INTO analytics_interfaces VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(name, minute) DO UPDATE SET
                    rx = rx + excluded.rx, tx = tx + excluded.tx,
                    seconds = seconds + excluded.seconds,
                    peak_rx = MAX(peak_rx, excluded.peak_rx), peak_tx = MAX(peak_tx, excluded.peak_tx)
            """, (name, int(stamp) // 60 * 60, rx, tx, seconds, rx / seconds, tx / seconds))
    if app_frame:
        app_stamp, app_seconds, apps = app_frame
        accepted = db.execute("INSERT OR IGNORE INTO analytics_samples VALUES (?, ?, ?, ?, ?, ?)",
                              ("app-clock", "", app_stamp, app_seconds, 0, 0)).rowcount
        if accepted:
            db.execute("""
                INSERT INTO analytics_app_coverage VALUES (?, ?)
                ON CONFLICT(minute) DO UPDATE SET seconds = seconds + excluded.seconds
            """, (int(app_stamp) // 60 * 60, app_seconds))
            db.executemany("INSERT INTO analytics_samples VALUES (?, ?, ?, ?, ?, ?)",
                           (("application", name, app_stamp, app_seconds, *counts)
                            for name, counts in apps.items()))
    return system_recorded


def settings(db):
    row = db.execute("SELECT value FROM analytics_settings WHERE id = 1").fetchone()
    return DEFAULT_SETTINGS | json.loads(row[0]) if row else DEFAULT_SETTINGS.copy()


def save(db, value):
    db.execute("INSERT OR REPLACE INTO analytics_settings VALUES (1, ?)",
               (json.dumps(value, allow_nan=False),))
    db.commit()


def reader(state):
    connection = sqlite3.connect(state.resolve().as_uri() + "?mode=ro", uri=True)
    connection.execute("BEGIN")
    return connection
