import { LitElement, html, nothing, unsafeCSS } from "lit";
import { renderQuestIcon } from "../icons/render";
import { registerCustomCard, type CardConfig } from "../types";
import styles from "./brain-buddy.css?inline";

const groups = [
  { id: "morning", label: "Morning", icon: "lucide:sun" },
  { id: "afternoon", label: "Afternoon", icon: "fa:cloud-sun" },
  { id: "evening", label: "Evening", icon: "lucide:moon" },
] as const;

type Window = (typeof groups)[number]["id"];
type Profile = { child_id: number; name: string; slug: string };
type Task = {
  id: number;
  title: string;
  icon?: string | null;
  window: Window;
  state: "open" | "completed";
  due_time: string | null;
};
type Attributes = {
  child_id?: number;
  brain_buddy_next_id?: number | null;
  brain_buddy_window?: Window | null;
  brain_buddy_roster?: Profile[];
  instances?: Task[];
  timezone?: string;
  present?: boolean;
};
type Entity = { state: string; attributes?: Attributes };
type Hass = {
  states?: Record<string, Entity>;
  callService(
    domain: string,
    service: string,
    fields: { instance_id: number; actor: "panel"; actor_child_id: number },
  ): Promise<unknown>;
};

const buddy = "/nestquest-static/brain-buddy.webp";
const wink = "/nestquest-static/brain-buddy-wink.webp";
const check = html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>`;
const arrow = html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h17m-7-7 7 7-7 7"/></svg>`;
const list = html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>`;

function available(entity: Entity | undefined): entity is Entity {
  return !!entity && entity.state !== "unavailable" && entity.state !== "unknown";
}

const clockOptions: Intl.DateTimeFormatOptions = {
  weekday: "long", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
};
const dueFormatter = new Intl.DateTimeFormat("en-US", {
  hour: "numeric", minute: "2-digit", timeZone: "UTC",
});

function formatClock(now: Date, timeZone?: string) {
  try {
    return new Intl.DateTimeFormat("en-US", { ...clockOptions, timeZone }).format(now);
  } catch {
    return new Intl.DateTimeFormat("en-US", clockOptions).format(now);
  }
}

function formatDue(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return Number.isFinite(hour) && Number.isFinite(minute)
    ? dueFormatter.format(new Date(Date.UTC(2000, 0, 1, hour, minute)))
    : value;
}

class BrainBuddyCard extends LitElement {
  static properties = {
    hass: { attribute: false },
    selectedId: { state: true },
    pendingId: { state: true },
    reactionId: { state: true },
    error: { state: true },
    now: { state: true },
  };

  declare hass?: Hass;
  declare selectedId: number | null;
  declare pendingId: number | null;
  declare reactionId: number | null;
  declare error: string;
  declare now: Date;
  private reactionTimer: ReturnType<typeof setTimeout> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private clockTimer: ReturnType<typeof setInterval> | undefined;

  constructor() {
    super();
    this.selectedId = null;
    this.pendingId = null;
    this.reactionId = null;
    this.error = "";
    this.now = new Date();
  }

  setConfig(_config: CardConfig) {}
  getCardSize() { return 8; }

  connectedCallback() {
    super.connectedCallback();
    this.now = new Date();
    this.clockTimer = setInterval(() => { this.now = new Date(); }, 15_000);
    const preload = new Image();
    preload.src = wink;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearTimeout(this.reactionTimer);
    clearTimeout(this.idleTimer);
    clearInterval(this.clockTimer);
    this.chooseProfile(null);
  }

  private chooseProfile(profileId: number | null) {
    this.selectedId = profileId;
    this.error = "";
    this.reactionId = null;
    clearTimeout(this.reactionTimer);
    this.resetIdleTimer();
  }

  private resetIdleTimer() {
    clearTimeout(this.idleTimer);
    if (this.selectedId === null) return;
    this.idleTimer = setTimeout(() => {
      if (this.pendingId !== null) {
        this.resetIdleTimer();
      } else {
        this.chooseProfile(null);
      }
    }, 40_000);
  }

  private async complete(profile: Profile, task: Task, fromFocus = false) {
    if (!this.hass || this.pendingId !== null || this.isDone(task)) return;
    this.pendingId = task.id;
    this.error = "";
    try {
      await this.hass.callService("nestquest", "complete_quest", {
        instance_id: task.id,
        actor: "panel",
        actor_child_id: profile.child_id,
      });
      if (!this.isConnected || this.selectedId !== profile.child_id) return;
      clearTimeout(this.reactionTimer);
      this.reactionId = task.id;
      this.reactionTimer = setTimeout(() => { this.reactionId = null; }, 1200);
    } catch {
      if (this.selectedId === profile.child_id) {
        this.error = "This task couldn’t be saved. Try checking it off again.";
      }
    } finally {
      this.pendingId = null;
    }
    if (this.selectedId !== profile.child_id) return;
    await this.updateComplete;
    const selector = fromFocus || !this.error ? ".focus-check" : `[data-task-id="${task.id}"]`;
    (this.renderRoot.querySelector<HTMLElement>(selector) ??
      this.renderRoot.querySelector<HTMLElement>(".focus h2"))?.focus();
  }

  private isDone(task: Task) {
    return task.state === "completed" || task.id === this.reactionId;
  }

  private renderProfiles(roster: Profile[]) {
    return html`<div class="profiles" role="group" aria-label="Child profile">
      ${roster.map((profile, index) => html`<button type="button" class="profile"
        aria-pressed=${String(this.selectedId === profile.child_id)}
        ?disabled=${this.pendingId !== null}
        @click=${() => this.chooseProfile(profile.child_id)}>
        <span class="avatar ${index % 2 ? "alternate" : ""}" aria-hidden="true">
          ${profile.name.charAt(0).toUpperCase()}
        </span>${profile.name}
      </button>`)}
    </div>`;
  }

  private renderRow(profile: Profile, task: Task, next: Task | undefined) {
    const highlighted = next === task;
    const label = html`
      ${highlighted ? html`<span class="next-tag">Next</span>` : nothing}
      <span class="task-icon">${renderQuestIcon(task.icon ?? null, list)}</span>
      <span class="task-main">
        <strong>${task.title}</strong>
        ${task.due_time ? html`<small>${formatDue(task.due_time)}</small>` : nothing}
      </span>`;
    return html`<li>
      ${this.isDone(task) ? html`<div class="task-row done">
        ${label}<span class="done-mark">${check}<span class="sr">Done</span></span>
      </div>` : html`<button type="button" class="task-row ${highlighted ? "highlight" : ""}"
        data-task-id=${task.id}
        aria-label=${`Check off ${task.title}, ${task.window}`}
        ?disabled=${this.pendingId !== null}
        @click=${() => void this.complete(profile, task)}>
        ${label}<span class="box-mark" aria-hidden="true"></span>
      </button>`}
    </li>`;
  }

  render() {
    const states = this.hass?.states ?? {};
    const household = states["sensor.nestquest_household_quests_due_today"];
    const attributes = available(household) ? household.attributes : undefined;
    const roster = attributes?.brain_buddy_roster ?? [];
    const profile = roster.find((entry) => entry.child_id === this.selectedId);
    const expected = profile && states[`sensor.nestquest_${profile.slug}_quests_due_today`];
    const child = profile && (expected?.attributes?.child_id === profile.child_id ? expected
      : Object.values(states).find((entry) =>
          entry.attributes?.child_id === profile.child_id && Array.isArray(entry.attributes?.instances)));
    const childReady = available(child);
    const tasks = (childReady ? child.attributes?.instances ?? [] : []).slice().sort((a, b) =>
      (a.due_time ?? "99:99").localeCompare(b.due_time ?? "99:99") || a.id - b.id);
    const current = groups.find((group) => group.id === attributes?.brain_buddy_window);
    const nextId = childReady ? child.attributes?.brain_buddy_next_id : null;
    const next = current && tasks.find((task) =>
      task.window === current.id && !this.isDone(task) &&
      (task.id === nextId || nextId === this.reactionId && nextId !== null));
    const checked = tasks.filter((task) => this.isDone(task)).length;
    let headline = next?.title;
    if (!headline) {
      if (!childReady) headline = "Checklist unavailable";
      else if (!tasks.length) headline = child.attributes?.present === false
        ? "No tasks while you’re away" : "Nothing scheduled today";
      else if (checked === tasks.length) headline = "All done for today!";
      else if (current && tasks.some((task) => task.window === current.id)) {
        headline = `${current.label} routine done`;
      } else headline = "No task up next";
    }

    return html`<main @pointerdown=${this.resetIdleTimer} @keydown=${this.resetIdleTimer}>
      <header class="wall-header">
        <div class="brand"><img src=${buddy} alt="">Brain Buddy</div>
        <time datetime=${this.now.toISOString()}>${formatClock(this.now, attributes?.timezone)}</time>
      </header>
      ${!profile ? html`<section class="start">
        <div>
          <h1>Choose your profile</h1>
          ${!attributes ? html`<p role="status">The checklist is unavailable right now.</p>`
            : roster.length ? this.renderProfiles(roster)
            : html`<p>A parent can enable profiles in Brain Buddy settings.</p>`}
        </div>
        <img src=${buddy} alt="">
      </section>` : html`<div class="wall-body">
        <div>
          <h1>${profile.name}’s day</h1>
          ${this.renderProfiles(roster)}
          ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
          <section class="focus" aria-label="Next step">
            <div class="focus-copy">
              ${next ? html`<span class="focus-label">${arrow}Next up</span>` : nothing}
              <h2 tabindex="-1" aria-live="polite">${headline}</h2>
              ${next ? html`
                <p>${current?.label}${next.due_time ? ` · ${formatDue(next.due_time)}` : ""}</p>
                <button type="button" class="focus-check" ?disabled=${this.pendingId !== null}
                  @click=${() => void this.complete(profile, next, true)}>
                  ${check}${this.pendingId === next.id ? "Saving…" : "Check off"}
                </button>` : nothing}
            </div>
            <img src=${this.reactionId !== null ? wink : buddy}
              class=${this.reactionId !== null ? "wink" : ""} alt="">
          </section>
        </div>
        <section class="wall-list" aria-label="Today's checklist">
          <div class="checklist-heading"><h2>Today’s checklist</h2>
            ${childReady ? html`<span>${checked} of ${tasks.length} done</span>` : nothing}
          </div>
          ${childReady ? html`<progress value=${checked} max=${tasks.length || 1}
            aria-label=${`${checked} of ${tasks.length} tasks done`}></progress>
            ${groups.map((group) => {
              const rows = tasks.filter((task) => task.window === group.id);
              return rows.length ? html`<section>
                <h3>${renderQuestIcon(group.icon, list)}${group.label}</h3>
                <ul>${rows.map((task) => this.renderRow(profile, task, next))}</ul>
              </section>` : nothing;
            })}` : html`<p role="status">The checklist is unavailable right now.</p>`}
        </section>
      </div>`}
    </main>`;
  }

  static styles = unsafeCSS(styles);
}

customElements.define("brain-buddy-card", BrainBuddyCard);
registerCustomCard({ type: "brain-buddy-card", name: "Brain Buddy", description: "Daily routine checklists for participating children." });
