"""Typed DAO layer for quest_instances and the append-only completion_events.

All SQL for these tables lives in this module per the feature
guardrails: callers get typed dataclasses back and never see raw rows
or SQL.  Every method is async and runs through
:class:`~.db.NestQuestDatabase`, so each statement executes on the HA
executor and the event loop never blocks.

Append-only policy (Feature 08, D-005): ``completion_events`` is
strictly append-only.  This module is where that property is enforced
mechanically — the completion-events DAO below exposes NO update or
delete method at all; completions append, un-completions append a
separate reversal event, and instance state derives from the latest
event.  A package-wide guard test (bottom of the test module) keeps
mutation SQL for this table out of every other module.

Upsert semantics: ``QuestInstancesDao.upsert`` is idempotent on
(definition_id, child_id, due_date, window) — re-running
materialization for a tuple whose instance already exists refreshes
only the generation-time snapshot columns and never duplicates a row.
The schema's UNIQUE(definition_id, child_id, due_date, window) is the
last line of defense.  The upsert refuses a child that is not an
assignee of the definition and a window outside ``const.QUEST_WINDOWS``
(D-008 multi-assignee, multi-window model).

``delete_future_uncompleted`` implements the Feature 06/07 rule that
reassignment and schedule edits regenerate future instances: it
removes only instances at or after the cutoff that have NO completion
event, inside one transaction, so an instance completed mid-call can
never be deleted.  Instances in the past are never touched (Feature 07
guardrail: never delete history), and no method here deletes a single
instance that has a completion event.
"""
from __future__ import annotations

import datetime
from dataclasses import dataclass

from .dao_children import _connection_lock
from .dao_rules import _validate_date, _validate_window
from .db import NestQuestDatabase

#: Timestamp policy for completion_events.occurred_at: strict UTC
#: ISO-8601 with explicit '+00:00' offset (module timestamp policy).
#: One accepted shape bounds lexicographic range queries correctly, so
#: the occurred-at scope does not guess at timestamp spellings.
_UTC_TIMESTAMP_FORMAT = "%Y-%m-%dT%H:%M:%S+00:00"


def _today() -> datetime.date:
    """Return the current local calendar date (the single date source).

    Every "today" read in this module goes through this one function so
    the delete clamp and the materialize walk's no-past guard read the
    same clock, and a caller or test can pin/roll that clock
    deterministically (e.g. a queued-across-midnight regression).  Pure
    clock read — no business rule lives here.
    """
    return datetime.date.today()


def _resolve_today(today: datetime.date | None) -> datetime.date:
    """Return the caller-resolved "today", or the host date when absent.

    The no-past guard and the delete cutoffs must compare due dates
    against the SAME calendar date the materialization horizon was built
    from.  Home Assistant's configured time zone can lag the host clock
    around midnight, so when the caller has already resolved the local
    date (``today``) that anchor is authoritative; ``None`` falls back to
    the host clock (:func:`_today`), which is exactly the previous
    behavior for callers with no household-local date.
    """
    return _today() if today is None else today


def _reject_past(due_date: str, today_iso: str) -> None:
    """Raise unless ``due_date`` is on or after ``today_iso``.

    The single no-past rule shared by :meth:`QuestInstancesDao.upsert`
    and :meth:`QuestInstancesDao.upsert_if_valid`: instances are never
    generated in the past, measured against the resolved "today".
    """
    if due_date < today_iso:
        raise ValueError(
            f"instances are never generated in the past: due_date "
            f"{due_date!r} is before today {today_iso!r}"
        )


def _validate_utc_timestamp(value: str, field: str) -> None:
    """Raise ValueError unless ``value`` is a strict UTC ISO-8601 stamp.

    Same strictness policy as _validate_date: parse with the exact
    format, then round-trip the parsed value against the input so
    non-padded or re-ordered shapes are rejected.  The round-trip
    strips the UTC offset (isoformat() omits it when the offset is
    zero), so the suffix is appended before comparing.
    """
    try:
        parsed = datetime.datetime.strptime(
            value, _UTC_TIMESTAMP_FORMAT
        )
    except (TypeError, ValueError):
        raise ValueError(
            f"{field} must be a UTC ISO-8601 timestamp "
            f"(YYYY-MM-DDTHH:MM:SS+00:00), got {value!r}"
        ) from None
    if parsed.isoformat() + "+00:00" != value:
        raise ValueError(
            f"{field} must be a strict UTC timestamp "
            f"(YYYY-MM-DDTHH:MM:SS+00:00), got {value!r}"
        )


def _next_day_start(date_str: str) -> str:
    """Return the UTC timestamp one second past ``date_str``'s last second.

    Gives range queries an exact half-open upper bound without
    fractional-second guessing.
    """
    day = datetime.date.fromisoformat(date_str)
    next_day = day + datetime.timedelta(days=1)
    return f"{next_day.isoformat()}T00:00:00+00:00"


@dataclass(frozen=True)
class QuestInstanceRecord:
    """One row of ``quest_instances``."""

    id: int
    definition_id: int
    child_id: int
    window: str
    due_date: str
    due_time: str | None
    generated_at: str


@dataclass(frozen=True)
class CompletionEventRecord:
    """One row of ``completion_events`` (append-only table)."""

    id: int
    instance_id: int
    child_id: int
    event_type: str
    actor_source: str
    actor_user_id: str | None
    actor_child_id: int | None
    occurred_at: str
    was_on_time: bool | None


_INSTANCE_COLUMNS = (
    "id, definition_id, child_id, window, due_date, due_time, generated_at"
)
_EVENT_COLUMNS = (
    "id, instance_id, child_id, event_type, actor_source, actor_user_id, "
    "actor_child_id, occurred_at, was_on_time"
)

#: The only event types the append path accepts; the schema CHECK is
#: the backstop, this is the DAO's typed front door.
EVENT_COMPLETED = "completed"
EVENT_UNCOMPLETED = "uncompleted"


def _instance_from_row(row: tuple) -> QuestInstanceRecord:
    return QuestInstanceRecord(
        id=row[0],
        definition_id=row[1],
        child_id=row[2],
        window=row[3],
        due_date=row[4],
        due_time=row[5],
        generated_at=row[6],
    )


def _event_from_row(row: tuple) -> CompletionEventRecord:
    return CompletionEventRecord(
        id=row[0],
        instance_id=row[1],
        child_id=row[2],
        event_type=row[3],
        actor_source=row[4],
        actor_user_id=row[5],
        actor_child_id=row[6],
        occurred_at=row[7],
        was_on_time=None if row[8] is None else bool(row[8]),
    )


class QuestInstancesDao:
    """Typed async access to the ``quest_instances`` table."""

    def __init__(self, database: NestQuestDatabase) -> None:
        self._database = database

    async def upsert(
        self,
        definition_id: int,
        child_id: int,
        due_date: str,
        generated_at: str,
        *,
        window: str,
        due_time: str | None = None,
        today: datetime.date | None = None,
    ) -> QuestInstanceRecord:
        """Create the dated instance for the widened key idempotently.

        The instance key is (definition_id, child_id, due_date, window)
        (D-008): running materialization twice for the same tuple
        yields ONE row — the ON CONFLICT path refreshes the
        generation-time snapshot columns (due_time) and regenerates the
        stamp, but can never create a duplicate.  The schema's
        UNIQUE(definition_id, child_id, due_date, window) backs this
        up, so the twice-daily case (two windows, one child, one date)
        yields two rows and the shared case (three assignees, one
        window) yields three.

        Guardrails enforced here:

        - ``due_date`` must be TODAY or later: instances are never
          generated in the past (Feature 07).  The caller's
          materialization horizon is future-dated by definition.
          ``today`` optionally pins the resolved household-local date the
          guard compares against (falling back to the host clock when
          omitted) so a household time zone behind the host around
          midnight is not misread as "past".
        - ``window`` must be one of ``const.QUEST_WINDOWS``.
        - An existing instance WITH a completion event is IMMUTABLE:
          the conflict path must not rewrite its snapshot columns
          (Feature 07/08).  The upsert refuses with ValueError in that
          case — silently no-oping would mask a materialization bug.
        - The child must be an assignee of the definition (D-008
          multi-assignee model).

        The definition must exist (validated atomically under the
        connection lock so a concurrent definition deactivation or
        child deletion cannot slip between check and insert).
        """
        _validate_date(due_date, "due_date")
        _validate_window(window)
        # Fail fast on obviously-past dates BEFORE queuing on the
        # connection lock (a nice early error); the AUTHORITATIVE
        # check runs after the lock is acquired, because a caller can
        # wait on the lock across midnight — a date that was "today"
        # at call time may be "yesterday" by the time the INSERT runs.
        # A caller-supplied ``today`` (household-local) is used for BOTH
        # checks and never re-read, since it is already the anchor the
        # batch runs against.
        today_date = _resolve_today(today)
        _reject_past(due_date, today_date.isoformat())
        async with _connection_lock(self._database):
            async with self._database.transaction():
                # Re-read "today" under the lock: this is the date the
                # insert actually executes on, so the no-past rule
                # holds across midnight rollovers.  A pinned household-local
                # anchor is exempt from the re-read (see above).
                if today is None:
                    today_date = _today()
                _reject_past(due_date, today_date.isoformat())
                definition = await self._database.fetch_one(
                    "SELECT 1 FROM quest_definitions WHERE id = ?",
                    (definition_id,),
                )
                if definition is None:
                    raise ValueError(
                        f"quest definition {definition_id} does not exist"
                    )
                assignee = await self._database.fetch_one(
                    "SELECT 1 FROM quest_definition_assignees "
                    "WHERE definition_id = ? AND child_id = ?",
                    (definition_id, child_id),
                )
                if assignee is None:
                    raise ValueError(
                        f"quest definition {definition_id} is not "
                        f"assigned to child {child_id}; instance must "
                        "carry an assigned child"
                    )
                existing = await self._database.fetch_one(
                    "SELECT 1 FROM completion_events "
                    "WHERE instance_id = (SELECT id FROM quest_instances "
                    "WHERE definition_id = ? AND child_id = ? "
                    "AND due_date = ? AND window = ?)",
                    (definition_id, child_id, due_date, window),
                )
                if existing is not None:
                    raise ValueError(
                        f"instance for (definition {definition_id}, "
                        f"child {child_id}, due_date {due_date!r}, "
                        f"window {window!r}) already has a completion "
                        "event and is immutable; it cannot be regenerated"
                    )
                await self._database.execute(
                    "INSERT INTO quest_instances (definition_id, child_id, "
                    "window, due_date, due_time, generated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT (definition_id, child_id, due_date, "
                    "window) DO UPDATE SET "
                    "due_time = excluded.due_time, "
                    "generated_at = excluded.generated_at",
                    (
                        definition_id,
                        child_id,
                        window,
                        due_date,
                        due_time,
                        generated_at,
                    ),
                )
                instance = await self.get(
                    definition_id, child_id, due_date, window
                )
        assert instance is not None
        return instance

    async def upsert_if_valid(
        self,
        definition_id: int,
        child_id: int,
        due_date: str,
        generated_at: str,
        *,
        window: str,
        due_time: str | None = None,
        today: datetime.date | None = None,
    ) -> QuestInstanceRecord | None:
        """Insert one dated instance iff its tuple is still materializable.

        This is the materialization walk's single write path.  Unlike the
        generic :meth:`upsert`, which validates only existence and
        assignment, this method re-validates EVERY materialization
        precondition in the SAME connection-lock-held transaction as the
        INSERT — closing the check-then-insert gap a concurrent config
        write could otherwise slip through:

        - the definition exists AND is active (a definition deactivated
          after the input snapshot is skipped, never written);
        - the child exists AND is active (a deactivated child is skipped);
        - the (definition, child) assignment link still exists (a removed
          assignment is skipped);
        - the window is still declared on the definition (a removed window
          is skipped);
        - the window's live ``due_time`` still EQUALS the caller-supplied
          ``due_time`` (NULL-safe: NULL == NULL counts as equal; a window
          with no due time matches a snapshot with no due time).  A
          window-time edit landed after the input snapshot makes the
          caller's ``due_time`` stale, and writing it would overwrite the
          newer due_time a concurrent regeneration already upserted — so
          the tuple is skipped instead of written.

        The due_time check closes the one check-then-insert gap this
        method previously left open: it re-validated every OTHER
        precondition but then wrote the snapshot's ``due_time``
        unconditionally, so a stale materialization could clobber a
        newer, concurrently-regenerated due_time.

        Returns the stored instance, or ``None`` when a precondition
        failed — the tuple no longer materializable, which the walk SKIPS
        rather than raising, so the rest of the batch is unaffected.  The
        no-past rule (instances are never generated in the past) is
        preserved from :meth:`upsert` and still raises ValueError; ``today``
        optionally pins the household-local anchor it compares against.  An
        instance that ALREADY has a completion event is also skipped
        (returns ``None``) rather than raised: it is immutable, so the
        walk leaves it untouched instead of failing the batch — the
        generic :meth:`upsert` keeps its hard refusal for the
        delete/regenerate path.
        """
        _validate_date(due_date, "due_date")
        _validate_window(window)
        # Fail fast on obviously-past dates before queuing on the lock;
        # the authoritative check re-runs under the lock (see upsert).
        today_date = _resolve_today(today)
        _reject_past(due_date, today_date.isoformat())
        async with _connection_lock(self._database):
            async with self._database.transaction():
                if today is None:
                    today_date = _today()
                _reject_past(due_date, today_date.isoformat())
                still_valid = await self._database.fetch_one(
                    "SELECT 1 FROM quest_definitions d "
                    "JOIN quest_definition_assignees a "
                    "ON a.definition_id = d.id "
                    "JOIN children c ON c.id = a.child_id "
                    "JOIN quest_definition_windows w "
                    "ON w.definition_id = d.id "
                    "WHERE d.id = ? AND a.child_id = ? AND w.window = ? "
                    "AND d.is_active = 1 AND c.is_active = 1 "
                    "AND w.due_time IS ? LIMIT 1",
                    (definition_id, child_id, window, due_time),
                )
                if still_valid is None:
                    # A config change invalidated the tuple since the
                    # snapshot: skip it rather than abort the batch.
                    return None
                existing = await self._database.fetch_one(
                    "SELECT 1 FROM completion_events "
                    "WHERE instance_id = (SELECT id FROM quest_instances "
                    "WHERE definition_id = ? AND child_id = ? "
                    "AND due_date = ? AND window = ?)",
                    (definition_id, child_id, due_date, window),
                )
                if existing is not None:
                    # The instance is already completed and therefore
                    # immutable: the walk SKIPS it (no-op) rather than
                    # rewriting its snapshot columns or failing the
                    # batch.  This is the materialization walk's skip,
                    # distinct from the generic :meth:`upsert` refusal.
                    return None
                await self._database.execute(
                    "INSERT INTO quest_instances (definition_id, child_id, "
                    "window, due_date, due_time, generated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT (definition_id, child_id, due_date, "
                    "window) DO UPDATE SET "
                    "due_time = excluded.due_time, "
                    "generated_at = excluded.generated_at",
                    (
                        definition_id,
                        child_id,
                        window,
                        due_date,
                        due_time,
                        generated_at,
                    ),
                )
                instance = await self.get(
                    definition_id, child_id, due_date, window
                )
        assert instance is not None
        return instance

    async def get(
        self,
        definition_id: int,
        child_id: int,
        due_date: str,
        window: str,
    ) -> QuestInstanceRecord | None:
        """Return the instance for the widened key tuple, or None."""
        row = await self._database.fetch_one(
            f"SELECT {_INSTANCE_COLUMNS} FROM quest_instances "
            "WHERE definition_id = ? AND child_id = ? AND due_date = ? "
            "AND window = ?",
            (definition_id, child_id, due_date, window),
        )
        return _instance_from_row(row) if row is not None else None

    async def get_by_id(self, instance_id: int) -> QuestInstanceRecord | None:
        """Return the instance with ``instance_id``, or None."""
        row = await self._database.fetch_one(
            f"SELECT {_INSTANCE_COLUMNS} FROM quest_instances WHERE id = ?",
            (instance_id,),
        )
        return _instance_from_row(row) if row is not None else None

    async def list_by_child_and_date(
        self, child_id: int, due_date: str
    ) -> list[QuestInstanceRecord]:
        """Return the child's instances due exactly on ``due_date``."""
        _validate_date(due_date, "due_date")
        rows = await self._database.fetch_all(
            f"SELECT {_INSTANCE_COLUMNS} FROM quest_instances "
            "WHERE child_id = ? AND due_date = ? ORDER BY id",
            (child_id, due_date),
        )
        return [_instance_from_row(row) for row in rows]

    async def list_by_date_range(
        self,
        child_id: int,
        range_start: str,
        range_end: str,
    ) -> list[QuestInstanceRecord]:
        """Return the child's instances with due_date in the closed range."""
        _validate_date(range_start, "range_start")
        _validate_date(range_end, "range_end")
        if range_end < range_start:
            raise ValueError(
                "range_end must be on or after range_start, got "
                f"{range_end!r} < {range_start!r}"
            )
        rows = await self._database.fetch_all(
            f"SELECT {_INSTANCE_COLUMNS} FROM quest_instances "
            "WHERE child_id = ? AND due_date >= ? AND due_date <= ? "
            "ORDER BY due_date, id",
            (child_id, range_start, range_end),
        )
        return [_instance_from_row(row) for row in rows]

    async def list_missed_unswept(
        self, today_iso: str, watermark: str | None
    ) -> list[QuestInstanceRecord]:
        """Return past-due open instances the sweep has not announced.

        Feature 11's missed-sweep query: ``due_date`` strictly before
        ``today_iso`` (past due), at or after ``watermark`` when one is
        recorded, and with NO completion event ever (the Feature 08
        append-only contract: an instance that was ever completed is
        never reported missed, even when later reversed — history keeps
        both rows and the sweep never mutates any).  The watermark is
        the household-local date the sweep last ran, and the window is
        ``[watermark, today)``: the nightly run entering day D+1 sweeps
        exactly day D's instances, so every day's quests are announced
        once — at the midnight after their due date — and a same-night
        rerun (watermark == today) sees an empty window.  Read-only;
        ordered deterministically by (due_date, id).
        """
        _validate_date(today_iso, "today_iso")
        if watermark is not None:
            _validate_date(watermark, "watermark")
        sql = (
            f"SELECT {_INSTANCE_COLUMNS} FROM quest_instances "
            "WHERE due_date < ? "
            "AND NOT EXISTS ("
            "  SELECT 1 FROM completion_events "
            "  WHERE instance_id = quest_instances.id"
            ")"
        )
        parameters: tuple = (today_iso,)
        if watermark is not None:
            sql += " AND due_date >= ?"
            parameters += (watermark,)
        sql += " ORDER BY due_date, id"
        rows = await self._database.fetch_all(sql, parameters)
        return [_instance_from_row(row) for row in rows]

    async def delete_future_uncompleted(
        self, definition_id: int, cutoff_date: str, *, today: datetime.date | None = None
    ) -> int:
        """Delete the definition's open instances at/after cutoff.

        Implements regeneration after a definition edit or reassignment
        (Features 06/07): only instances at or after the cutoff with NO
        completion event are removed, inside one transaction — an
        instance that gains a completion event mid-flight cannot be
        deleted.  The cutoff cannot be backdated below today: "future"
        is measured against TODAY (materialization regenerates the
        rolling horizon from now), so a caller cannot use this to
        rewrite past open instances either — the day-rollover missed
        sweep (Feature 11) handles past-due instances instead.  ``today``
        optionally pins the household-local anchor the clamp compares
        against (falling back to the host clock when omitted).  Any
        instance with a completion event is never touched, regardless of
        its date.
        Returns the number deleted.
        """
        _validate_date(cutoff_date, "cutoff_date")
        async with _connection_lock(self._database):
            async with self._database.transaction():
                # "today" is read under the lock: the DELETE actually
                # executes on this date, so a caller queued across
                # midnight cannot delete instances that became past
                # while it waited (backdating is clamped to the
                # execution date, not the call date).
                today_date = _resolve_today(today)
                effective_cutoff = max(cutoff_date, today_date.isoformat())
                result = await self._database.execute(
                    "DELETE FROM quest_instances WHERE definition_id = ? "
                    "AND due_date >= ? AND NOT EXISTS ("
                    "  SELECT 1 FROM completion_events "
                    "  WHERE instance_id = quest_instances.id"
                    ")",
                    (definition_id, effective_cutoff),
                )
        return result.rowcount

    async def delete_future_uncompleted_for_child(
        self, child_id: int, cutoff_date: str, *, today: datetime.date | None = None
    ) -> tuple[int, str]:
        """Delete the child's open instances at/after cutoff, across every
        definition, returning ``(deleted, effective_cutoff)``.

        Child-scoped counterpart to :meth:`delete_future_uncompleted`,
        used when a child's presence changes (Feature 09): only instances
        at or after the cutoff with NO completion event are removed, inside
        one transaction — an instance that gains a completion event
        mid-flight cannot be deleted.  The cutoff cannot be backdated below
        today, for the same reason as the definition-scoped method (see its
        docstring).  ``today`` optionally pins the household-local anchor
        the clamp compares against (falling back to the host clock when
        omitted).
        Any instance with a completion event is never touched, regardless
        of its date.

        Returns the number deleted and the effective cutoff that was
        actually applied (``max(cutoff_date, today)``, read under the
        lock).  The caller (:func:`~.materialize.regenerate_for_child`)
        passes that effective cutoff back as its re-materialization anchor,
        so the delete and the rebuild share ONE execution-day even when the
        call is queued across midnight — instead of the caller re-reading a
        stale "today" and materializing a window the delete already
        superseded.
        """
        _validate_date(cutoff_date, "cutoff_date")
        async with _connection_lock(self._database):
            async with self._database.transaction():
                # "today" is read under the lock, matching the
                # definition-scoped method: the DELETE executes on this
                # date, so a caller queued across midnight cannot delete
                # instances that became past while it waited.
                today_date = _resolve_today(today)
                effective_cutoff = max(cutoff_date, today_date.isoformat())
                result = await self._database.execute(
                    "DELETE FROM quest_instances WHERE child_id = ? "
                    "AND due_date >= ? AND NOT EXISTS ("
                    "  SELECT 1 FROM completion_events "
                    "  WHERE instance_id = quest_instances.id"
                    ")",
                    (child_id, effective_cutoff),
                )
        return result.rowcount, effective_cutoff


class CompletionEventsDao:
    """Typed append-only access to the ``completion_events`` table.

    APPEND-ONLY BY CONSTRUCTION: this class exposes ``append`` and the
    three read methods below, and NOTHING else.  There is no update,
    no delete, no upsert — completions and un-completions both arrive
    through :meth:`append` as new rows, and history is immutable
    (Feature 08 done-condition: no code path updates or deletes an
    event).  The package-wide leak-guard test additionally fails if
    mutation SQL for this table ever appears in any module.
    """

    def __init__(self, database: NestQuestDatabase) -> None:
        self._database = database

    async def append(
        self,
        instance_id: int,
        child_id: int,
        event_type: str,
        actor_source: str,
        occurred_at: str,
        was_on_time: bool | None,
        *,
        actor_user_id: str | None = None,
        actor_child_id: int | None = None,
    ) -> CompletionEventRecord:
        """Append one completion or un-completion event.

        ``actor_source`` is 'user' (an admin action: ``actor_user_id``
        set, ``actor_child_id`` NULL) or 'panel' (a panel tap: no user
        id, and ``actor_child_id`` carrying the tapped child profile,
        D-008); the actor-pair CHECKs enforce this shape at the schema
        level.  ``occurred_at`` must be the module's one strict UTC
        shape (YYYY-MM-DDTHH:MM:SS+00:00) so lexicographic range
        queries stay exact.  ``was_on_time`` is required (True/False)
        for completions; for un-completions it may be None or the
        reversed completion's flag (Feature 08 still deciding).  The
        instance, child and — for panel events — the tapped child must
        exist — validated atomically under the connection lock.
        """
        if event_type not in (EVENT_COMPLETED, EVENT_UNCOMPLETED):
            raise ValueError(
                f"event_type must be '{EVENT_COMPLETED}' or "
                f"'{EVENT_UNCOMPLETED}', got {event_type!r}"
            )
        if actor_source not in ("user", "panel", "ios"):
            raise ValueError(
                f"actor_source must be 'user', 'panel' or 'ios', got "
                f"{actor_source!r}"
            )
        if actor_source == "user" and not actor_user_id:
            raise ValueError(
                "actor_source 'user' requires actor_user_id"
            )
        if actor_source != "user" and actor_user_id is not None:
            raise ValueError(
                f"actor_source {actor_source!r} must not carry actor_user_id"
            )
        if actor_source != "user" and actor_child_id is None:
            raise ValueError(
                f"actor_source {actor_source!r} requires actor_child_id "
                "(the tapped child profile)"
            )
        if actor_source == "user" and actor_child_id is not None:
            raise ValueError(
                "actor_source 'user' must not carry actor_child_id"
            )
        if was_on_time is not None and type(was_on_time) is not bool:
            raise ValueError(
                f"was_on_time must be True, False or None, got "
                f"{was_on_time!r}"
            )
        if event_type == EVENT_COMPLETED and was_on_time is None:
            raise ValueError(
                "a completed event requires was_on_time (True/False)"
            )
        _validate_utc_timestamp(occurred_at, "occurred_at")
        async with _connection_lock(self._database):
            async with self._database.transaction():
                instance = await self._database.fetch_one(
                    "SELECT child_id FROM quest_instances WHERE id = ?",
                    (instance_id,),
                )
                if instance is None:
                    raise ValueError(
                        f"quest instance {instance_id} does not exist"
                    )
                if instance[0] != child_id:
                    raise ValueError(
                        f"quest instance {instance_id} belongs to child "
                        f"{instance[0]}, not {child_id}"
                    )
                child = await self._database.fetch_one(
                    "SELECT 1 FROM children WHERE id = ?", (child_id,)
                )
                if child is None:
                    raise ValueError(f"child {child_id} does not exist")
                if actor_child_id is not None:
                    tapped = await self._database.fetch_one(
                        "SELECT 1 FROM children WHERE id = ?",
                        (actor_child_id,),
                    )
                    if tapped is None:
                        raise ValueError(
                            f"actor_child_id {actor_child_id} does not "
                            "reference an existing child"
                        )
                result = await self._database.execute(
                    "INSERT INTO completion_events (instance_id, child_id, "
                    "event_type, actor_source, actor_user_id, "
                    "actor_child_id, occurred_at, was_on_time) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        instance_id,
                        child_id,
                        event_type,
                        actor_source,
                        actor_user_id,
                        actor_child_id,
                        occurred_at,
                        None if was_on_time is None else int(was_on_time),
                    ),
                )
                event = await self._database.fetch_one(
                    f"SELECT {_EVENT_COLUMNS} FROM completion_events "
                    "WHERE id = ?",
                    (result.lastrowid,),
                )
        assert event is not None
        return _event_from_row(event)

    async def list_by_instance(
        self, instance_id: int
    ) -> list[CompletionEventRecord]:
        """Return every event for the instance, in append order."""
        rows = await self._database.fetch_all(
            f"SELECT {_EVENT_COLUMNS} FROM completion_events "
            "WHERE instance_id = ? ORDER BY id",
            (instance_id,),
        )
        return [_event_from_row(row) for row in rows]

    async def list_by_child_and_date_range(
        self,
        child_id: int,
        range_start: str,
        range_end: str,
        *,
        due_date_scope: bool = True,
    ) -> list[CompletionEventRecord]:
        """Return the child's events for instances due in the closed range.

        Scopes by the INSTANCE's due date (the day the task was owed),
        not the event's wall-clock timestamp: history reporting asks
        "what happened to the tasks due that day" (Feature 13).  Set
        ``due_date_scope=False`` to filter by ``occurred_at`` date
        instead.  Ordered by instance, then event id.
        """
        _validate_date(range_start, "range_start")
        _validate_date(range_end, "range_end")
        if range_end < range_start:
            raise ValueError(
                "range_end must be on or after range_start, got "
                f"{range_end!r} < {range_start!r}"
            )
        if due_date_scope:
            predicate = (
                "SELECT id FROM quest_instances WHERE child_id = ? "
                "AND due_date >= ? AND due_date <= ?"
            )
            parameters: list[object] = [child_id, range_start, range_end]
        else:
            # Occurred-at scope: occurred_at is validated to the one
            # accepted UTC shape at append time, so half-open day
            # bounds in that same shape are exact (no spelling drift).
            occurred_start = f"{range_start}T00:00:00+00:00"
            occurred_end = f"{range_end}T23:59:59+00:00"
            query = (
                f"SELECT {_EVENT_COLUMNS} FROM completion_events "
                "WHERE child_id = ? AND occurred_at >= ? "
                "AND occurred_at < ? ORDER BY instance_id, id"
            )
            rows = await self._database.fetch_all(
                query,
                [
                    child_id,
                    occurred_start,
                    _next_day_start(range_end),
                ],
            )
            return [_event_from_row(row) for row in rows]
        rows = await self._database.fetch_all(
            f"SELECT {_EVENT_COLUMNS} FROM completion_events "
            f"WHERE instance_id IN ({predicate}) "
            "ORDER BY instance_id, id",
            tuple(parameters),
        )
        return [_event_from_row(row) for row in rows]

    async def get_latest_for_instance(
        self, instance_id: int
    ) -> CompletionEventRecord | None:
        """Return the instance's most recent event, or None if untouched.

        Instance current state derives from this event (Feature 08):
        'completed' means done, 'uncompleted' as the latest means open
        again, None means never completed.
        """
        row = await self._database.fetch_one(
            f"SELECT {_EVENT_COLUMNS} FROM completion_events "
            "WHERE instance_id = ? ORDER BY id DESC LIMIT 1",
            (instance_id,),
        )
        return _event_from_row(row) if row is not None else None