"""Pilot pairing, shared checklist, completion and revocation contracts."""

from __future__ import annotations

import asyncio
import datetime
from types import SimpleNamespace

from api import routes_panel
from api.auth import require_admin
from tests.admin_jwt_harness import make_token

from test_api_panel import _PanelRunner, _events_for_instance, _seed_household


async def test_parent_operations_require_admin_group(admin_client):
    client = admin_client
    parent = {"Authorization": f"Bearer {make_token()}"}
    child = await client.post(
        "/api/v1/admin/children", headers=parent, json={"display_name": "Ada"}
    )
    child_id = child.json()["id"]
    profiles = "/api/v1/admin/brain-buddy/profiles"
    profile = f"{profiles}/{child_id}"
    devices = profile + "/devices"
    pair = "/api/v1/brain-buddy/pair"
    await client.put(profile, headers=parent, json={"enabled": True})
    code = (await client.post(profile + "/code", headers=parent)).json()["code"]
    paired = await client.post(pair, json={"code": code, "device_name": "Tablet"})
    assert paired.status_code == 200
    original = (await client.get(devices, headers=parent)).json()["devices"]
    device = f"{devices}/{original[0]['id']}"
    pending = (await client.post(profile + "/code", headers=parent)).json()["code"]

    non_admin = {"Authorization": f"Bearer {make_token(groups=['other'])}"}
    for headers, status in [({}, 401), (non_admin, 403)]:
        assert (await client.get(profiles, headers=headers)).status_code == status
        denied = await client.put(profile, headers=headers, json={"enabled": False})
        assert denied.status_code == status
        assert (await client.post(profile + "/code", headers=headers)).status_code == status
        assert (await client.get(devices, headers=headers)).status_code == status
        assert (await client.delete(device, headers=headers)).status_code == status

    assert (await client.get(profiles, headers=parent)).json()["enabled_child_ids"] == [child_id]
    assert (await client.get(devices, headers=parent)).json()["devices"] == original
    second = await client.post(pair, json={"code": pending, "device_name": "Phone"})
    assert second.status_code == 200
    assert (await client.delete(device, headers=parent)).status_code == 204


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

        runner.app.dependency_overrides[require_admin] = lambda: SimpleNamespace()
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


async def test_review_devices_only_see_fictional_checklists(tmp_path, monkeypatch):
    from dataclasses import replace
    import hashlib

    from api.app import create_app
    from api.brain_buddy_review import TOKEN_PREFIX

    now = datetime.datetime(2026, 9, 22, 10, 30).astimezone()
    monkeypatch.setattr(routes_panel, "_local_now", lambda: now)
    db_path = str(tmp_path / "household.db")
    seed = await _seed_household(db_path, now.date(), now)
    review_dir = tmp_path / "app-review"
    review_dir.mkdir()
    code_file = review_dir / "pairing.sha256"
    code_file.write_text(hashlib.sha256(b"0123456789ABCDEF").hexdigest())
    runner = _PanelRunner(db_path)
    runner.app = create_app(replace(runner.app.state.config, review_demo_dir=str(review_dir)))

    async with runner as (_, client):
        prefix = "/api/v1/brain-buddy"
        pair_url = prefix + "/pair"
        checklist_url = prefix + "/checklist"
        panel_url = "/api/v1/panel/snapshot"
        panel = {"Authorization": f"Bearer {runner.app.state.config.panel_token}"}
        original = (await client.get(panel_url, headers=panel)).json()
        assert (await client.post(pair_url, json={"code": "invalid", "device_name": "Review"})).status_code == 400
        assert (await client.get(checklist_url)).status_code == 401

        payload = {"code": "0123-4567-89ab-cdef", "device_name": "Review"}
        first, second = await asyncio.gather(
            client.post(pair_url, json=payload), client.post(pair_url, json=payload)
        )
        assert first.status_code == second.status_code == 200
        assert first.headers["Cache-Control"] == "no-store"
        first_token = first.json()["token"]
        second_token = second.json()["token"]
        assert first_token != second_token and first_token.startswith(TOKEN_PREFIX)
        first_headers = {"Authorization": "Bearer " + first_token}
        second_headers = {"Authorization": "Bearer " + second_token}

        initial = await client.get(checklist_url, headers=first_headers)
        assert initial.headers["Cache-Control"] == "no-store"
        assert initial.json()["child_name"] == "Jamie"
        assert initial.json()["next_instance_id"] == 1
        assert initial.json()["instances"][0]["title"] == "Brush teeth"

        completed_url = prefix + "/instances/1/complete"
        assert (await client.post(completed_url, headers=first_headers)).json() == {"status": "done"}
        assert (await client.post(completed_url, headers=first_headers)).json() == {"status": "done"}
        advanced = (await client.get(checklist_url, headers=first_headers)).json()
        assert advanced["next_instance_id"] == 2
        assert advanced["instances"][0]["state"] == "completed"
        assert (await client.get(checklist_url, headers=second_headers)).json() == initial.json()
        assert (await client.post(prefix + "/instances/100/complete", headers=first_headers)).status_code == 404
        assert (await client.get(panel_url, headers=first_headers)).status_code == 401
        admin = "/api/v1/admin/brain-buddy/profiles"
        assert (await client.get(admin, headers=first_headers)).status_code == 401
        assert (await client.get(panel_url, headers=panel)).json() == original
        assert await _events_for_instance(runner.app.state.db.database, seed.pack_bag_instance.id) == []

        code_file.unlink()
        assert (await client.get(checklist_url, headers=first_headers)).status_code == 401
        assert (await client.post(completed_url, headers=second_headers)).status_code == 401
        assert (await client.post(pair_url, json=payload)).status_code == 400


async def test_review_code_is_disabled_by_default(tmp_path):
    async with _PanelRunner(str(tmp_path / "household.db")) as (_, client):
        payload = {"code": "0123456789ABCDEF", "device_name": "Review"}
        response = await client.post("/api/v1/brain-buddy/pair", json=payload)
        assert response.status_code == 400
        forged = {"Authorization": "Bearer review.invalid"}
        response = await client.get("/api/v1/brain-buddy/checklist", headers=forged)
        assert response.status_code == 401
