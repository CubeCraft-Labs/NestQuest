import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://homeassistant.local/brain-buddy",
  pretendToBeVisual: true,
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
  if (!(key in globalThis)) {
    try { globalThis[key] = dom.window[key]; } catch { /* Unused jsdom accessor. */ }
  }
}
globalThis.window = dom.window;
await import("../../custom_components/nestquest/www/nestquest-cards.js");

function fixture(callService) {
  const open = (id, title, window, due_time) => ({ id, title, window, due_time, state: "open" });
  const card = document.createElement("brain-buddy-card");
  const day = {
    child_id: 1,
    brain_buddy_next_id: 11,
    instances: [
      open(11, "Brush teeth", "morning", "07:30"),
      open(12, "Fill water bottle", "morning", "08:00"),
      open(13, "Read for ten minutes", "evening", null),
    ],
  };
  card.hass = {
    callService,
    states: {
      "sensor.nestquest_household_quests_due_today": {
        state: "3",
        attributes: {
          brain_buddy_roster: [{ child_id: 1, name: "Jamie", slug: "jamie" }],
          brain_buddy_window: "morning",
          timezone: "UTC",
        },
      },
      "sensor.nestquest_jamie_quests_due_today": { state: "3", attributes: day },
    },
  };
  document.body.append(card);
  return card;
}

test("the wall completes as the selected child and advances after success", async () => {
  const calls = [];
  const card = fixture(async (...args) => { calls.push(args); });
  try {
    await card.updateComplete;
    assert.equal(card.shadowRoot.querySelector(".task-row"), null);
    card.shadowRoot.querySelector(".profile").click();
    await card.updateComplete;
    assert.equal(card.shadowRoot.querySelector(".focus h2").textContent, "Brush teeth");
    assert.equal(card.shadowRoot.querySelectorAll(".task-row").length, 3);
    card.shadowRoot.querySelector(".focus-check").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await card.updateComplete;
    assert.deepEqual(calls, [
      ["nestquest", "complete_quest", { instance_id: 11, actor: "panel", actor_child_id: 1 }],
    ]);
    assert.equal(card.shadowRoot.querySelector(".focus h2").textContent, "Fill water bottle");
    assert.match(card.shadowRoot.querySelector(".focus img").src, /brain-buddy-wink\.webp$/);
    assert.equal(card.shadowRoot.querySelector("progress").value, 1);
  } finally {
    card.remove();
  }
});

test("a failed wall checkoff keeps the task open and Buddy attentive", async () => {
  const card = fixture(async () => { throw new Error("Service unavailable"); });
  try {
    await card.updateComplete;
    card.shadowRoot.querySelector(".profile").click();
    await card.updateComplete;
    card.shadowRoot.querySelector(".focus-check").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await card.updateComplete;
    assert.match(card.shadowRoot.querySelector("[role=alert]").textContent, /couldn’t be saved/);
    assert.equal(card.shadowRoot.querySelector(".focus h2").textContent, "Brush teeth");
    assert.match(card.shadowRoot.querySelector(".focus img").src, /brain-buddy\.webp$/);
    assert.equal(card.shadowRoot.querySelector("progress").value, 0);
  } finally {
    card.remove();
  }
});
