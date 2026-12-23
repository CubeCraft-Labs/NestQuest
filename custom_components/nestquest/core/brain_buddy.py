"""Brain Buddy's shared routine ordering and device enrollment store."""

from __future__ import annotations

import datetime
import hashlib
import secrets

from .const import QUEST_WINDOWS, WINDOW_CLOCK_RANGES
from .dao_children import ChildrenDao
from .db import NestQuestDatabase
from .snapshot import QuestInstanceView

PAIR_CODE_LIFETIME_SECONDS = 600


def routine_window(now: datetime.datetime) -> str | None:
    """Resolve the active window with the later window winning at 17:00."""
    wall_time = now.strftime("%H:%M")
    for window in reversed(QUEST_WINDOWS):
        start, end = WINDOW_CLOCK_RANGES[window]
        if start <= wall_time <= end:
            return window
    return None


def next_instance_id(
    instances: tuple[QuestInstanceView, ...], window: str | None
) -> int | None:
    """Highlight the current routine's first open task, with untimed tasks last."""
    candidate = min(
        (item for item in instances if item.window == window and item.state == "open"),
        key=lambda item: (
            item.due_time is None, item.due_time or "", item.instance_id
        ),
        default=None,
    )
    return candidate.instance_id if candidate else None


def normalize_pairing_code(code: str) -> str | None:
    normalized = "".join(code.replace("-", "").split()).upper()
    if len(normalized) != 16 or any(char not in "0123456789ABCDEF" for char in normalized):
        return None
    return normalized


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


class BrainBuddyStore:
    def __init__(self, database: NestQuestDatabase) -> None:
        self._database = database

    async def enabled_ids(self) -> set[int]:
        rows = await self._database.fetch_all(
            "SELECT child_id FROM brain_buddy_profiles"
        )
        return {row[0] for row in rows}

    async def set_enabled(self, child_id: int, enabled: bool) -> bool:
        if not enabled:
            await self._database.execute(
                "DELETE FROM brain_buddy_profiles WHERE child_id = ?", (child_id,)
            )
            return False
        await ChildrenDao(self._database).enroll_brain_buddy(child_id)
        return await self._database.fetch_one(
            "SELECT 1 FROM brain_buddy_profiles WHERE child_id = ?", (child_id,)
        ) is not None

    async def issue_code(self, child_id: int, now: int) -> str | None:
        raw = secrets.token_hex(8).upper()
        row = await self._database.fetch_one(
            """
            INSERT INTO brain_buddy_devices (child_id, code_hash, code_expires_at)
            SELECT child_id, ?, ? FROM brain_buddy_profiles WHERE child_id = ?
            ON CONFLICT (child_id) WHERE token_hash IS NULL DO UPDATE SET
                code_hash = excluded.code_hash,
                code_expires_at = excluded.code_expires_at
            RETURNING id
            """,
            (_digest(raw), now + PAIR_CODE_LIFETIME_SECONDS, child_id),
        )
        if row is None:
            return None
        return "-".join(raw[start:start + 4] for start in range(0, len(raw), 4))

    async def pair(self, code: str, device_name: str, now: int) -> str | None:
        normalized = normalize_pairing_code(code)
        if normalized is None:
            return None
        token = secrets.token_urlsafe(32)
        paired_at = datetime.datetime.fromtimestamp(now, datetime.timezone.utc)
        row = await self._database.fetch_one(
            """
            UPDATE brain_buddy_devices
            SET code_hash = NULL, code_expires_at = NULL,
                token_hash = ?, device_name = ?, paired_at = ?
            WHERE code_hash = ? AND code_expires_at > ?
            RETURNING id
            """,
            (_digest(token), device_name, paired_at.isoformat(), _digest(normalized), now),
        )
        return token if row else None

    async def paired_child(self, token: str) -> int | None:
        row = await self._database.fetch_one(
            "SELECT child_id FROM brain_buddy_devices WHERE token_hash = ?",
            (_digest(token),),
        )
        return row[0] if row else None

    async def devices(self, child_id: int) -> list[tuple[int, str, str]]:
        return await self._database.fetch_all(
            "SELECT id, device_name, paired_at FROM brain_buddy_devices "
            "WHERE child_id = ? AND token_hash IS NOT NULL ORDER BY id",
            (child_id,),
        )

    async def revoke(self, child_id: int, device_id: int) -> None:
        await self._database.execute(
            "DELETE FROM brain_buddy_devices WHERE child_id = ? AND id = ?",
            (child_id, device_id),
        )
