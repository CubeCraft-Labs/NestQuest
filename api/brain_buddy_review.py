"""App Review sessions, backed only by a separate database of fictional tasks."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
from pathlib import Path
import secrets
import sqlite3

from api.nestquest_core import core_brain_buddy, core_snapshot

TOKEN_PREFIX = "review."
SESSION_LIFETIME = timedelta(days=7)
DEMO_TASKS = (
    (1, "Brush teeth", "morning", "07:15"),
    (2, "Pack backpack", "morning", "07:35"),
    (3, "Put lunch in backpack", "morning", "07:45"),
    (4, "Put homework away", "afternoon", "16:00"),
    (5, "Read for ten minutes", "evening", "19:15"),
)
DEMO_TASK_IDS = {task[0] for task in DEMO_TASKS}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS review_sessions (
    token_digest TEXT PRIMARY KEY,
    code_digest TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_checkoffs (
    token_digest TEXT NOT NULL REFERENCES review_sessions(token_digest) ON DELETE CASCADE,
    task_id INTEGER NOT NULL,
    PRIMARY KEY (token_digest, task_id)
);
"""


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


class BrainBuddyReview:
    """Authenticate a reviewer and record progress without opening the household DB."""

    def __init__(self, directory: str) -> None:
        self._directory = Path(directory)
        self._database = self._directory / "review.sqlite3"

    def _code_digest(self) -> str | None:
        try:
            value = (self._directory / "pairing.sha256").read_text(encoding="ascii").strip()
        except (OSError, UnicodeError):
            return None
        if len(value) != 64 or any(char not in "0123456789abcdef" for char in value):
            return None
        return value

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self._database, timeout=5)) as database, database:
            database.execute("PRAGMA foreign_keys = ON")
            yield database

    def pair(self, code: str) -> str | None:
        normalized = core_brain_buddy.normalize_pairing_code(code)
        expected = self._code_digest()
        if normalized is None or expected is None or not hmac.compare_digest(_digest(normalized), expected):
            return None

        now = datetime.now(timezone.utc)
        token = TOKEN_PREFIX + secrets.token_urlsafe(32)
        with self._connection() as database:
            database.executescript(_SCHEMA)
            database.execute(
                "DELETE FROM review_sessions WHERE expires_at <= ? OR code_digest != ?",
                (int(now.timestamp()), expected),
            )
            database.execute(
                "INSERT INTO review_sessions VALUES (?, ?, ?)",
                (_digest(token), expected, int((now + SESSION_LIFETIME).timestamp())),
            )
        return token

    @contextmanager
    def _session(self, token: str, *, write: bool = False) -> Iterator[sqlite3.Connection | None]:
        expected = self._code_digest()
        if expected is None or not self._database.is_file():
            yield None
            return
        with self._connection() as database:
            if write:
                database.execute("BEGIN IMMEDIATE")
            valid = database.execute(
                """
                SELECT 1 FROM review_sessions
                WHERE token_digest = ? AND code_digest = ? AND expires_at > ?
                """,
                (_digest(token), expected, int(datetime.now(timezone.utc).timestamp())),
            ).fetchone()
            yield database if valid else None

    def checklist(self, token: str) -> dict | None:
        with self._session(token) as database:
            if database is None:
                return None
            completed = {
                row[0]
                for row in database.execute(
                    "SELECT task_id FROM review_checkoffs WHERE token_digest = ?",
                    (_digest(token),),
                )
            }
        today = datetime.now(timezone.utc).date().isoformat()
        instances = tuple(
            core_snapshot.QuestInstanceView(
                instance_id=task_id,
                definition_id=task_id,
                child_id=1,
                title=title,
                icon=None,
                window=window,
                due_date=today,
                due_time=due_time,
                state="done" if task_id in completed else "open",
                overdue=False,
                completed_at=None,
                was_on_time=None,
            )
            for task_id, title, window, due_time in DEMO_TASKS
        )
        return {
            "child_name": "Jamie",
            "today": today,
            "timezone": "UTC",
            "current_window": "morning",
            "next_instance_id": core_brain_buddy.next_instance_id(instances, "morning"),
            "instances": core_snapshot.instance_payload(instances, include_missed=False),
        }

    def complete(self, token: str, task_id: int) -> str | None:
        with self._session(token, write=True) as database:
            if database is None:
                return None
            if task_id not in DEMO_TASK_IDS:
                return "not_found"
            database.execute(
                "INSERT OR IGNORE INTO review_checkoffs VALUES (?, ?)",
                (_digest(token), task_id),
            )
        return "done"
