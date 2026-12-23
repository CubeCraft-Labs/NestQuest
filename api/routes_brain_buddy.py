"""Parent-managed enrollment and the native app's child-only API."""

from __future__ import annotations

import asyncio
import time
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, Field, StringConstraints

from api import host_zone
from api.auth import require_admin_jwt
from api.brain_buddy_review import TOKEN_PREFIX
from api.nestquest_core import (
    core_brain_buddy,
    core_completion,
    core_dao_children,
    core_dao_instances,
    core_snapshot,
)
from api.routes_panel import _household_clock
from api.transitions import publish_quest_completed

admin_router = APIRouter(
    prefix="/api/v1/admin/brain-buddy",
    dependencies=[Depends(require_admin_jwt)],
)
child_router = APIRouter(prefix="/api/v1/brain-buddy")


class EnableProfile(BaseModel):
    enabled: bool


class PairDevice(BaseModel):
    code: str = Field(min_length=1, max_length=64)
    device_name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]


def _store(request: Request):
    return core_brain_buddy.BrainBuddyStore(request.app.state.db.database)


def _reject_device() -> HTTPException:
    return HTTPException(
        401, "Device is not paired", headers={"WWW-Authenticate": "Bearer"}
    )


def _review_token(authorization: str | None) -> str | None:
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token.startswith(TOKEN_PREFIX) or len(token) > 128:
        return None
    return token


async def _child_from_device(request: Request, authorization: str | None) -> int:
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not 1 <= len(token) <= 128:
        raise _reject_device()
    child_id = await _store(request).paired_child(token)
    if child_id is None:
        raise _reject_device()
    return child_id


@admin_router.get("/profiles")
async def list_profiles(request: Request):
    return {"enabled_child_ids": sorted(await _store(request).enabled_ids())}


@admin_router.put("/profiles/{child_id}")
async def enable_profile(child_id: int, body: EnableProfile, request: Request):
    async with request.app.state.brain_buddy_lock:
        child = await core_dao_children.ChildrenDao(request.app.state.db.database).get(child_id)
        if child is None:
            raise HTTPException(404, "Child not found")
        enabled = await _store(request).set_enabled(child_id, body.enabled)
        if body.enabled and not enabled:
            raise HTTPException(409, "Only active child profiles can join the pilot")
        request.app.state.publisher.publish("brain_buddy_profiles_changed", {})
        return {"enabled": enabled}


@admin_router.post("/profiles/{child_id}/code")
async def issue_code(child_id: int, request: Request, response: Response):
    async with request.app.state.brain_buddy_lock:
        code = await _store(request).issue_code(child_id, int(time.time()))
    if code is None:
        raise HTTPException(409, "Enable Brain Buddy for this child first")
    response.headers["Cache-Control"] = "no-store"
    return {"code": code, "expires_in": core_brain_buddy.PAIR_CODE_LIFETIME_SECONDS}


@admin_router.get("/profiles/{child_id}/devices")
async def list_devices(child_id: int, request: Request):
    devices = await _store(request).devices(child_id)
    return {
        "devices": [
            {"id": device_id, "name": name, "paired_at": paired_at}
            for device_id, name, paired_at in devices
        ]
    }


@admin_router.delete("/profiles/{child_id}/devices/{device_id}", status_code=204)
async def revoke_device(child_id: int, device_id: int, request: Request):
    async with request.app.state.brain_buddy_lock:
        await _store(request).revoke(child_id, device_id)
    return Response(status_code=204)


@child_router.post("/pair")
async def pair_device(body: PairDevice, request: Request, response: Response):
    review = request.app.state.brain_buddy_review
    token = await asyncio.to_thread(review.pair, body.code) if review else None
    if token is None:
        async with request.app.state.brain_buddy_lock:
            token = await _store(request).pair(body.code, body.device_name, int(time.time()))
    if token is None:
        raise HTTPException(400, "This pairing code is invalid or expired")
    response.headers["Cache-Control"] = "no-store"
    return {"token": token}


@child_router.get("/checklist")
async def checklist(
    request: Request, response: Response, authorization: Annotated[str | None, Header()] = None
):
    response.headers["Cache-Control"] = "no-store"
    if token := _review_token(authorization):
        review = request.app.state.brain_buddy_review
        demo = await asyncio.to_thread(review.checklist, token) if review else None
        if demo is None:
            raise _reject_device()
        return demo

    async with request.app.state.brain_buddy_lock:
        child_id = await _child_from_device(request, authorization)
        database = request.app.state.db.database
        settings, now = await _household_clock(database)
        snapshot = await core_snapshot.build_snapshot(database, settings, now, only_child_id=child_id)
        if not snapshot.children:
            raise _reject_device()
        child = snapshot.children[0]
        window = core_brain_buddy.routine_window(now)
    return {
        "child_name": child.child_name,
        "today": snapshot.today_iso,
        "timezone": host_zone.effective_timezone(snapshot.timezone),
        "current_window": window,
        "next_instance_id": core_brain_buddy.next_instance_id(child.instances, window),
        "instances": core_snapshot.instance_payload(child.instances, include_missed=False),
    }


@child_router.post("/instances/{instance_id}/complete")
async def complete(
    instance_id: int, request: Request, authorization: Annotated[str | None, Header()] = None
):
    if token := _review_token(authorization):
        review = request.app.state.brain_buddy_review
        status = await asyncio.to_thread(review.complete, token, instance_id) if review else None
        if status is None:
            raise _reject_device()
        if status == "not_found":
            raise HTTPException(404, "Task not found on today's checklist")
        return {"status": status}

    async with request.app.state.brain_buddy_lock:
        child_id = await _child_from_device(request, authorization)
        database = request.app.state.db.database
        _, now = await _household_clock(database)
        instance = await core_dao_instances.QuestInstancesDao(database).get_by_id(instance_id)
        if (
            instance is None
            or instance.child_id != child_id
            or instance.due_date != now.date().isoformat()
        ):
            raise HTTPException(404, "Task not found on today's checklist")
        result = await core_completion.complete_instance(
            database, instance_id, actor_source="ios", actor_child_id=child_id, now=now
        )
        if result.appended:
            await publish_quest_completed(
                database, instance_id, result.was_on_time, now.date(), request.app.state.publisher
            )
    return {"status": str(result)}
