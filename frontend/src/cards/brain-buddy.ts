import { LitElement, css, html, nothing } from "lit";
import { registerCustomCard, type CardConfig } from "../types";

type Profile = { child_id: number; name: string; slug: string };
type Task = {
  id: number;
  title: string;
  window: string;
  state: string;
  due_time: string | null;
};
type Attributes = {
  child_id?: number;
  brain_buddy_next_id?: number | null;
  brain_buddy_window?: string | null;
  brain_buddy_roster?: Profile[];
  instances?: Task[];
};
type Hass = {
  states?: Record<string, { state: string; attributes?: Attributes }>;
  callService(domain: string, service: string, fields: Record<string, number>): Promise<unknown>;
};

const groups = ["morning", "afternoon", "evening"];

class BrainBuddyCard extends LitElement {
  static properties = {
    hass: { attribute: false },
    selectedId: { state: true },
    pendingId: { state: true },
    reactionId: { state: true },
    error: { state: true },
  };

  declare hass?: Hass;
  declare selectedId: number | null;
  declare pendingId: number | null;
  declare reactionId: number | null;
  declare error: string;
  private reactionTimer: ReturnType<typeof setTimeout> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    super();
    this.selectedId = null;
    this.pendingId = null;
    this.reactionId = null;
    this.error = "";
  }

  setConfig(_config: CardConfig) {}
  getCardSize() { return 8; }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this.reactionTimer !== undefined) clearTimeout(this.reactionTimer);
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
  }

  private chooseProfile(profileId: number | null) {
    this.selectedId = profileId;
    this.error = "";
    this.reactionId = null;
    this.resetIdleTimer();
  }

  private resetIdleTimer() {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    if (this.selectedId === null) return;
    this.idleTimer = setTimeout(() => {
      if (this.pendingId !== null) {
        this.resetIdleTimer();
      } else {
        this.chooseProfile(null);
      }
    }, 40_000);
  }

  private async complete(profile: Profile, task: Task) {
    if (!this.hass || this.pendingId !== null) return;
    this.pendingId = task.id;
    this.error = "";
    try {
      await this.hass.callService("nestquest", "complete_quest", {
        instance_id: task.id,
        actor_child_id: profile.child_id,
      });
      if (this.reactionTimer !== undefined) clearTimeout(this.reactionTimer);
      this.reactionId = task.id;
      this.reactionTimer = setTimeout(() => { this.reactionId = null; }, 1200);
    } catch {
      this.error = "This task couldn’t be saved. Try checking it off again.";
    } finally {
      this.pendingId = null;
    }
  }

  render() {
    const states = this.hass?.states ?? {};
    const household = states["sensor.nestquest_household_quests_due_today"];
    const unavailable = !household || ["unavailable", "unknown"].includes(household.state);
    const roster = unavailable ? [] : household.attributes?.brain_buddy_roster ?? [];
    const profile = roster.find((entry) => entry.child_id === this.selectedId);
    const expected = profile && states["sensor.nestquest_" + profile.slug + "_quests_due_today"];
    const child = expected?.attributes?.child_id === profile?.child_id ? expected
      : Object.values(states).find((entry) =>
        entry.attributes?.child_id === profile?.child_id && Array.isArray(entry.attributes?.instances));
    const childReady = child && !["unavailable", "unknown"].includes(child.state);
    const items = childReady ? child.attributes?.instances ?? [] : [];
    const next = child?.attributes?.brain_buddy_next_id;
    const active = household?.attributes?.brain_buddy_window;
    const currentFirst = active ? [active, ...groups.filter((group) => group !== active)] : groups;

    return html`
      <main @pointerdown=${this.resetIdleTimer} @keydown=${this.resetIdleTimer}>
        <header>
          <div>
            ${profile ? html`<button class="back" ?disabled=${this.pendingId !== null}
              @click=${() => this.chooseProfile(null)}>Switch profile</button>` : nothing}
            <h1>${profile ? profile.name + "’s checklist" : "Brain Buddy"}</h1>
          </div>
          <div class="brain ${this.reactionId !== null ? "smile" : ""}" aria-hidden="true">
            <span class="fold"></span><span class="fold second"></span>
            <span class="eye"></span><span class="eye right"></span><span class="mouth"></span>
          </div>
        </header>
        ${!profile ? html`
          ${unavailable ? html`<p role="status">The checklist is unavailable right now.</p>`
            : roster.length ? html`<div class="profiles">${roster.map((entry) => html`
              <button @click=${() => this.chooseProfile(entry.child_id)}>${entry.name}</button>`
            )}</div>` : html`<p>A parent can enable profiles in Brain Buddy settings.</p>`}
        ` : html`
          ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
          ${!childReady ? html`<p role="status">The checklist is unavailable right now.</p>`
            : !items.length ? html`<p>There are no tasks for today.</p>` : nothing}
          ${currentFirst.map((group) => {
            const tasks = items.filter((item) => item.window === group).sort((a, b) =>
              (a.due_time ?? "99:99").localeCompare(b.due_time ?? "99:99") || a.id - b.id);
            if (!tasks.length) return nothing;
            return html`<section>
              <h2>${group}</h2>
              <ul>${tasks.map((task) => {
                const completed = task.state === "completed" || this.reactionId === task.id;
                const highlighted = !completed && next === task.id;
                return html`<li class=${highlighted ? "next" : ""}>
                  <div>
                    ${highlighted ? html`<span class="next-label">Next</span>` : nothing}
                    <span>${task.title}</span>
                    ${task.due_time ? html`<small>${task.due_time}</small>` : nothing}
                  </div>
                  ${completed ? html`<span aria-label="Completed">✓</span>` : html`
                    <button class="check" ?disabled=${this.pendingId !== null}
                      aria-label=${"Check off " + task.title}
                      @click=${() => void this.complete(profile, task)}>
                      ${this.pendingId === task.id ? "Saving…" : "Check off"}
                    </button>
                  `}
                </li>`;
              })}</ul>
            </section>`;
          })}
        `}
      </main>
    `;
  }

  static styles = css`
    :host { display: block; color: #211a2c; font-family: system-ui, sans-serif; }
    main { box-sizing: border-box; min-height: 100%; background: #f6f0fb; padding: clamp(1rem, 4vw, 3rem); }
    header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: 2rem; }
    h1 { margin: .2rem 0 0; font-size: clamp(2rem, 5vw, 4rem); }
    h2 { margin: 1.5rem 0 .65rem; text-transform: capitalize; }
    .profiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: 1rem; }
    button { border: 0; border-radius: .85rem; min-height: 3.25rem; padding: .65rem 1rem; font: inherit; font-weight: 650; cursor: pointer; color: #402363; background: #fff; }
    button:focus-visible { outline: 3px solid #64329d; outline-offset: 3px; }
    button:disabled { cursor: default; opacity: .65; }
    .profiles button { min-height: 5.5rem; font-size: 1.45rem; }
    ul { list-style: none; margin: 0; padding: 0; display: grid; gap: .5rem; }
    li { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: .65rem 1rem; min-height: 3.5rem; border-radius: .85rem; background: #fff; font-size: 1.12rem; }
    li.next { background: #e8d9fa; box-shadow: inset 4px 0 #7145a4; }
    .next-label, small { display: block; font-size: .85rem; }
    .next-label { color: #512489; font-weight: 750; margin-bottom: .15rem; }
    button.check { background: #eee4f8; white-space: nowrap; }
    .error { color: #73293e; }
    .brain { position: relative; flex: 0 0 72px; height: 51px; border-radius: 42% 44% 38% 42%; background: #dfb4ec; }
    .brain::before { content: ""; position: absolute; inset: -6px 5px 14px; background: #dfb4ec; border-radius: 50% 50% 45% 45%; }
    .fold { position: absolute; top: 2px; left: 32px; width: 12px; height: 12px; border-left: 2px solid #ac70b9; border-radius: 8px; transform: rotate(-18deg); }
    .fold.second { left: 45px; transform: rotate(30deg); }
    .eye { position: absolute; top: 21px; left: 20px; width: 5px; height: 7px; border-radius: 4px; background: #552d62; }
    .eye.right { left: 46px; }
    .mouth { position: absolute; top: 34px; left: 32px; width: 8px; border-bottom: 2px solid #552d62; }
    .smile .mouth { top: 30px; height: 6px; width: 11px; border-radius: 0 0 7px 7px; }
    @media (prefers-reduced-motion: no-preference) {
      .brain.smile { animation: happy .35s ease-out; }
      @keyframes happy { 45% { transform: translateY(-4px) rotate(-5deg); } }
    }
  `;
}

customElements.define("brain-buddy-card", BrainBuddyCard);
registerCustomCard({ type: "brain-buddy-card", name: "Brain Buddy", description: "Daily routine checklists for participating children." });
