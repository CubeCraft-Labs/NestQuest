"""Pilot pairing, shared checklist, completion and revocation contracts."""

from __future__ import annotations

import asyncio
import datetime
from types import SimpleNamespace

from api import routes_panel
from api.auth import require_admin_jwt

from test_api_panel import _PanelRunner, _events_for_instance, _seed_household


async def test_parent_pairing_and_child_checkoffs(tmp_path, monkeypatch):
    now = datetime.datetime(2026, 9, 22, 10, 30).astimezone()
    monkeypatch.setattr(routes_panel, "_local_now", lambda: now)
    db_path = str(tmp_path / "pilot.db")
    seed = await _seed_household(db_path, now.date(), now)
    async with _PanelRunner(db_path) as (runner, client):
        admin = "/api/v1/admin/brain-buddy/profiles"
        own = f"{admin}/{seed.ada.id}"
        child_api = "/api/v1/brain-buddy"
        checklist = f"{child_api}/checklist"
        panel = {"Authorization": f"Bearer {runner.app.state.config.panel_token}"}
        database = runner.app.state.db.database
        assert (await client.put(own, json={"enabled": True})).status_code == 401
        assert (await client.get(checklist, headers=panel)).status_code == 401

        runner.app.dependency_overrides[require_admin_jwt] = lambda: SimpleNamespace()
        assert (await client.get(admin)).json() == {"enabled_child_ids": []}
        assert (await client.post(own + "/code")).status_code == 409
        assert (await client.put(own, json={"enabled": True})).json() == {"enabled": True}
        code = (await client.post(own + "/code")).json()["code"]
        body = {"code": code, "device_name": "Family iPhone"}
        pairings = await asyncio.gather(
            client.post(f"{child_api}/pair", json=body),
            client.post(f"{child_api}/pair", json=body),
        )
        assert sorted(response.status_code for response in pairings) == [200, 400]
        key = next(response.json()["token"] for response in pairings if response.is_success)
        paired = {"Authorization": f"Bearer {key}"}

        initial = (await client.get(checklist, headers=paired)).json()
        assert initial["child_name"] == "Ada"
        assert initial["current_window"] == "morning"
        assert initial["next_instance_id"] == seed.pack_bag_instance.id
        assert {item["child_id"] for item in initial["instances"]} == {seed.ada.id}
        roster = (await client.get("/api/v1/panel/snapshot", headers=panel)).json()
        assert roster["brain_buddy_window"] == "morning"
        assert [child["child_id"] for child in roster["children"] if child["brain_buddy_enabled"]] == [
            seed.ada.id
        ]
        assert roster["children"][0]["brain_buddy_next_id"] == initial["next_instance_id"]

        wrong_child = f"{child_api}/instances/{seed.brush_teeth_instance.id}/complete"
        assert (await client.post(wrong_child, headers=paired)).status_code == 404
        old_task = f"{child_api}/instances/{seed.stale_instance.id}/complete"
        assert (await client.post(old_task, headers=paired)).status_code == 404
        task = f"{child_api}/instances/{seed.pack_bag_instance.id}/complete"
        done = await asyncio.gather(
            client.post(task, headers=paired), client.post(task, headers=paired)
        )
        assert [response.json() for response in done] == [{"status": "done"}] * 2
        events = await _events_for_instance(database, seed.pack_bag_instance.id)
        assert len(events) == 1 and events[0].actor_source == "ios"
        assert events[0].was_on_time is False
        assert (await client.get(checklist, headers=paired)).json()["next_instance_id"] is None

        devices = (await client.get(own + "/devices")).json()["devices"]
        assert [device["name"] for device in devices] == ["Family iPhone"]
        revoke = f"{own}/devices/{devices[0]['id']}"
        assert (await client.delete(revoke)).status_code == 204
        assert (await client.get(checklist, headers=paired)).status_code == 401

        next_code = (await client.post(own + "/code")).json()["code"]
        repaired = await client.post(
            child_api + "/pair", json={"code": next_code, "device_name": "iPad"}
        )
        child_headers = {"Authorization": "Bearer " + repaired.json()["token"]}
        assert (await client.put(own, json={"enabled": False})).json() == {"enabled": False}
        assert (await client.get(checklist, headers=child_headers)).status_code == 401
        assert (await client.get(own + "/devices")).json() == {"devices": []}
