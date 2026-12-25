import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import TodayTab, { PERMISSION_NOTE } from "./TodayTab";
import type { AdminSnapshot, SnapshotInstance } from "../api/snapshot";
import { TransitionsProvider } from "../api/useTransitions";
import { frame, testStream, type TestStream } from "../api/testStream";
import { storeTokens } from "../auth/oidc";
import { AppTimezoneProvider } from "../time/AppTimezone";

function instance(overrides: Partial<SnapshotInstance>): SnapshotInstance {
  return {
    id: 0,
    definition_id: 1,
    child_id: 1,
    title: "Quest",
    icon: null,
    window: "morning",
    due_time: null,
    state: "open",
    overdue: false,
    completed_at: null,
    on_time: null,
    ...overrides,
  };
}

const SNAPSHOT: AdminSnapshot = {
  today_iso: "2026-09-23",
  cycle_day: 5,
  current_window: "morning",
  children: [
    {
      child_id: 1,
      child_name: "Declan",
      present: true,
      next_present: null,
      due_today: 7,
      completed_today: 3,
      remaining_today: 4,
      completion_pct: 43,
      next_instance_id: 11,
      instances: [
        instance({ id: 11, title: "Brush teeth", due_time: "07:30", overdue: true }),
        instance({
          id: 12,
          title: "Make bed",
          state: "completed",
          completed_at: "2026-09-23T11:04:00Z",
          on_time: true,
        }),
        instance({ id: 13, title: "Homework", window: "afternoon", due_time: "16:00" }),
        // Overdue but already completed: not counted as overdue.
        instance({
          id: 14,
          title: "Pack bag",
          state: "completed",
          overdue: true,
          completed_at: "2026-09-23T10:00:00Z",
          on_time: false,
        }),
      ],
    },
    {
      child_id: 2,
      child_name: "Maeve",
      present: true,
      next_present: null,
      due_today: 4,
      completed_today: 4,
      remaining_today: 0,
      completion_pct: 100,
      instances: [],
    },
    {
      child_id: 3,
      child_name: "Rory",
      present: false,
      next_present: "2026-10-01",
      due_today: 0,
      completed_today: 0,
      remaining_today: 0,
      completion_pct: 0,
      instances: [],
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

async function renderReady() {
  fetchMock.mockResolvedValue(jsonResponse(SNAPSHOT));
  render(<TodayTab />);
  await screen.findByRole("button", { name: "Declan" });
}

describe("TodayTab", () => {
  beforeAll(() => {
    // A negative-offset zone: `new Date("2026-09-23")` would read as Sep 22 here.
    vi.stubEnv("TZ", "America/Los_Angeles");
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    sessionStorage.clear();
    storeTokens({ access_token: "at-123", expires_in: 600 });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("fetches the admin snapshot with the Bearer token", async () => {
    await renderReady();
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/v1\/admin\/snapshot$/);
    expect(init.headers.Authorization).toBe("Bearer at-123");
  });

  it("shows the date and keeps the cycle day in the household overview", async () => {
    await renderReady();
    expect(screen.getByRole("heading", { name: "Today" })).toBeTruthy();
    expect(screen.getByText("Wednesday, September 23")).toBeTruthy();
    expect(screen.getByText("Cycle day 5 of 14")).toBeTruthy();
  });

  it("orders open tasks by routine, due time (untimed last), then instance id", async () => {
    const instances = [
      instance({ id: 4, title: "Brush teeth", window: "evening", due_time: "19:30" }),
      instance({ id: 5, title: "Breakfast" }),
      instance({ id: 8, title: "Water bottle", due_time: "07:50" }),
      instance({ id: 7, title: "Pack lunch", due_time: "07:50" }),
      instance({ id: 11, title: "Brush teeth", due_time: "07:30", overdue: true }),
      instance({ id: 2, title: "Backpack", window: "afternoon" }),
    ];
    fetchMock.mockResolvedValue(jsonResponse({
      ...SNAPSHOT, children: [{ ...SNAPSHOT.children[0], instances }],
    }));
    render(<TodayTab />);
    const list = await screen.findByRole("list", { name: "To do" });
    expect(within(list).getAllByRole("listitem").map((row) => row.dataset.testid))
      .toEqual(["task-11", "task-7", "task-8", "task-5", "task-2", "task-4"]);
  });

  it.each([
    ["2026-09-23T15:59:59Z", "afternoon", "2026-09-23", "Homework"],
    ["2026-09-23T20:59:59Z", "evening", "2026-09-23", "Read"],
    ["2026-09-24T03:59:59Z", "morning", "2026-09-24", "Get dressed"],
  ] as const)("refreshes at the household minute boundary after %s without a transition", async (
    before, window, date, title,
  ) => {
    // New York household, Los Angeles browser. Only the API decides what's next.
    vi.useFakeTimers({ now: new Date(before) });
    fetchMock.mockResolvedValueOnce(jsonResponse({ effective_timezone: "America/New_York" }))
      .mockResolvedValueOnce(jsonResponse(SNAPSHOT))
      .mockResolvedValueOnce(jsonResponse({
        ...SNAPSHOT, today_iso: date, current_window: window,
        children: [SNAPSHOT.children[0], {
          ...SNAPSHOT.children[1], completed_today: 0, next_instance_id: 25,
          instances: [instance({ id: 25, child_id: 2, title, window })],
        }],
      }));
    await act(async () => { render(<AppTimezoneProvider><TodayTab /></AppTimezoneProvider>); });
    fireEvent.click(screen.getByRole("button", { name: "Maeve" }));
    expect(screen.getByText("4 of 4 done")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByText("Maeve’s checklist")).toBeTruthy();
    expect(screen.getByText("0 of 4 done")).toBeTruthy();
    expect(screen.getByText(`Next up · ${title}`)).toBeTruthy();
    if (date !== SNAPSHOT.today_iso) expect(screen.getByText("Thursday, September 24")).toBeTruthy();
  });

  it("pauses minute refreshes while hidden and catches up on return", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    fetchMock.mockImplementation(async () => jsonResponse(SNAPSHOT));
    await act(async () => { render(<TodayTab />); });
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    cleanup();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stat row shows done, remaining and overdue totals", async () => {
    await renderReady();
    expect(screen.getByTestId("stat-done").textContent).toBe("7Done");
    expect(screen.getByTestId("stat-remaining").textContent).toBe("4Remaining");
    expect(screen.getByTestId("stat-overdue").textContent).toBe("1Overdue");
  });

  it("the selected child shows their progress and checklist", async () => {
    await renderReady();
    const bar = screen.getByRole("progressbar", { name: "Declan progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("43");
    expect((bar.firstElementChild as HTMLElement).style.width).toBe("43%");
    expect(screen.getByText("3 of 7 done")).toBeTruthy();
    expect(screen.getByText("Next up · Brush teeth")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Declan" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /Pair an iPhone/ })).toBeTruthy();
  });

  it("profiles switch the checklist and preserve presence and completion status", async () => {
    await renderReady();
    fireEvent.click(screen.getByRole("button", { name: "Maeve" }));
    expect(screen.getByRole("heading", { name: "Maeve’s checklist" })).toBeTruthy();
    expect(screen.getByText("4 of 4 done")).toBeTruthy();
    expect(screen.queryByText("Brush teeth")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Rory" }));
    expect(screen.getByRole("heading", { name: "Rory’s checklist" })).toBeTruthy();
    expect(within(screen.getByTestId("child-3")).getByText("Away · returns Oct 1")).toBeTruthy();
  });

  it("shows open tasks, marks earlier due times, and offers Undo on completed tasks", async () => {
    await renderReady();
    const todo = screen.getByRole("list", { name: "To do" });
    const overdue = within(todo).getByTestId("task-11");
    expect(within(overdue).getByText("Brush teeth")).toBeTruthy();
    expect(within(overdue).getByText("Due earlier")).toBeTruthy();
    expect(within(todo).getByText("Homework")).toBeTruthy();

    const completed = within(screen.getByRole("list", { name: "Done" })).getByTestId("task-12");
    expect(within(completed).getByText("Make bed")).toBeTruthy();
    // 11:04Z is 4:04 AM in Los Angeles (PDT).
    expect(completed.textContent).toContain("Completed 4:04 AM");
    expect(within(completed).getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Mark done" })).toBeNull();
  });

  it("pairs from Today with the selected child and explicit opt-in", async () => {
    const pilot = "/api/v1/admin/brain-buddy/profiles";
    const writes: { path: string; method: string; body: unknown }[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/snapshot")) return jsonResponse(SNAPSHOT);
      if (pathname === pilot) return jsonResponse({ enabled_child_ids: [1] });
      writes.push({ path: pathname, method: init?.method ?? "GET", body: init?.body ?? null });
      if (pathname === pilot + "/2") return jsonResponse({ enabled: true });
      if (pathname === pilot + "/2/code") return jsonResponse({ code: "ABCD-EF12-3456-7890", expires_in: 600 });
      throw new Error("Unexpected request");
    });
    render(<TodayTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Maeve" }));
    fireEvent.click(screen.getByRole("button", { name: /Pair an iPhone/ }));
    const sheet = await screen.findByRole("dialog", { name: "Pair a device" });
    expect((within(sheet).getByRole("combobox", { name: "Child" }) as HTMLSelectElement).value).toBe("2");
    const optIn = await within(sheet).findByRole("checkbox", { name: "Include this child in the pilot" });
    const create = within(sheet).getByRole("button", { name: "Create pairing code" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(optIn);
    expect(writes).toEqual([]);
    fireEvent.click(create);
    expect(await within(sheet).findByText("ABCD-EF12-3456-7890")).toBeTruthy();
    expect(writes).toEqual([
      { path: pilot + "/2", method: "PUT", body: JSON.stringify({ enabled: true }) },
      { path: pilot + "/2/code", method: "POST", body: null },
    ]);
  });

  it("permission note carries the exact copy", async () => {
    await renderReady();
    expect(PERMISSION_NOTE).toBe(
      "Undo is admin-only. A panel tap can never reverse a completion.",
    );
    expect(screen.getByTestId("permission-note").textContent).toBe(PERMISSION_NOTE);
  });

  it("scroll column ends with 92px bottom padding", async () => {
    await renderReady();
    expect(screen.getByTestId("today-scroll").style.paddingBottom).toBe("92px");
  });

  it("shows a loading state while the snapshot is in flight", () => {
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    render(<TodayTab />);
    expect(screen.getByTestId("today-loading").textContent).toContain("Loading");
    expect(screen.getByTestId("today-scroll").style.paddingBottom).toBe("92px");
  });

  it("shows an error state on a failed fetch and retries", async () => {
    fetchMock.mockResolvedValueOnce(new Response("boom", { status: 500 }));
    render(<TodayTab />);
    const error = await screen.findByTestId("today-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toContain("could not be loaded");

    fetchMock.mockResolvedValueOnce(jsonResponse(SNAPSHOT));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Declan" })).toBeTruthy();
  });

  it("shows the refusal message when the API answers 403", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 403 }));
    render(<TodayTab />);
    const error = await screen.findByTestId("today-error");
    expect(error.textContent).toContain("nestquest-admins");
  });
});

/** SNAPSHOT after instance 12 ("Make bed") is reversed back to open. */
const AFTER_UNDO: AdminSnapshot = {
  ...SNAPSHOT,
  children: SNAPSHOT.children.map((child) =>
    child.child_id !== 1
      ? child
      : {
          ...child,
          completed_today: 2,
          remaining_today: 5,
          completion_pct: 29,
          instances: child.instances.map((i) =>
            i.id === 12 ? { ...i, state: "open" as const, completed_at: null, on_time: null } : i,
          ),
        },
  ),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("TodayTab Undo and live updates", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let snapshots: AdminSnapshot[];
  let uncomplete: () => Promise<Response>;
  let streams: TestStream[];

  function calls(pathSuffix: string, method = "GET") {
    return fetchMock.mock.calls.filter(
      ([url, init]) =>
        new URL(String(url), "http://x").pathname.endsWith(pathSuffix) &&
        (init?.method ?? "GET") === method,
    );
  }

  beforeAll(() => {
    vi.stubEnv("TZ", "America/Los_Angeles");
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    sessionStorage.clear();
    storeTokens({ access_token: "at-123", expires_in: 600 });
    snapshots = [SNAPSHOT, AFTER_UNDO];
    uncomplete = () =>
      Promise.resolve(jsonResponse({ instance_id: 12, state: "open", appended: true }));
    streams = [];
    fetchMock = vi.fn((url: string) => {
      const path = new URL(url, "http://x").pathname;
      if (path.endsWith("/api/v1/admin/snapshot")) {
        const next = snapshots.length > 1 ? snapshots.shift()! : snapshots[0];
        return Promise.resolve(jsonResponse(next));
      }
      if (path.endsWith("/api/v1/admin/instances/12/uncomplete")) return uncomplete();
      if (path.endsWith("/api/v1/admin/events")) {
        const stream = testStream();
        streams.push(stream);
        return Promise.resolve(stream.response);
      }
      return Promise.resolve(jsonResponse({ detail: "unexpected" }, 500));
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("Undo POSTs uncomplete for the completed instance and refetches the snapshot", async () => {
    render(<TodayTab />);
    const row = await screen.findByTestId("task-12");
    fireEvent.click(within(row).getByRole("button", { name: "Undo" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo checkoff" }));

    await waitFor(() => expect(within(screen.getByRole("list", { name: "To do" })).getByTestId("task-12")).toBeTruthy());
    const posts = calls("/api/v1/admin/instances/12/uncomplete", "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0][1].headers.Authorization).toBe("Bearer at-123");
    expect(calls("/api/v1/admin/snapshot")).toHaveLength(2);
    // The reversed instance is open again: one fewer done, one more remaining.
    expect(screen.getByTestId("stat-done").textContent).toBe("6Done");
    expect(screen.getByTestId("stat-remaining").textContent).toBe("5Remaining");
    expect(screen.queryByTestId("today-undo-error")).toBeNull();
  });

  it("disables Undo while the request is in flight (no double submit)", async () => {
    const pending = deferred<Response>();
    uncomplete = () => pending.promise;
    render(<TodayTab />);
    const row = await screen.findByTestId("task-12");
    const button = within(row).getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    const other = within(screen.getByTestId("task-14")).getByRole("button", { name: "Undo" }) as HTMLButtonElement;

    fireEvent.click(button);
    const confirm = screen.getByRole("button", { name: "Undo checkoff" }) as HTMLButtonElement;
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm.disabled).toBe(true));
    expect(confirm.textContent).toBe("Undoing…");
    // Every Undo is disabled while one reversal is in flight.
    expect(other.disabled).toBe(true);
    fireEvent.click(confirm);
    fireEvent.click(other);
    expect(calls("/api/v1/admin/instances/12/uncomplete", "POST")).toHaveLength(1);
    expect(calls("/uncomplete", "POST")).toHaveLength(1);

    pending.resolve(jsonResponse({ instance_id: 12, state: "open", appended: true }));
    await waitFor(() => expect(within(screen.getByRole("list", { name: "To do" })).getByTestId("task-12")).toBeTruthy());
    expect(other.disabled).toBe(false);
  });

  it("a failed Undo shows a message and leaves the view intact", async () => {
    uncomplete = () => Promise.resolve(jsonResponse({ detail: "instance 12 not found" }, 404));
    render(<TodayTab />);
    const row = await screen.findByTestId("task-12");
    fireEvent.click(within(row).getByRole("button", { name: "Undo" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo checkoff" }));

    const alert = await screen.findByTestId("today-undo-error");
    expect(alert.textContent).toContain("The completion could not be undone: instance 12 not found");
    // Still the original snapshot: nothing refetched, the row and its Undo remain usable.
    expect(calls("/api/v1/admin/snapshot")).toHaveLength(1);
    const button = within(screen.getByTestId("task-12")).getByRole("button", {
      name: "Undo",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.getByTestId("stat-done").textContent).toBe("7Done");

    fireEvent.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("today-undo-error")).toBeNull();
  });

  it("a transition on the live stream refetches the snapshot without a reload", async () => {
    const { unmount } = render(
      <TransitionsProvider>
        <TodayTab />
      </TransitionsProvider>,
    );
    await screen.findByTestId("task-12");
    await waitFor(() => expect(streams).toHaveLength(1));
    const [, init] = calls("/api/v1/admin/events")[0];
    expect(init.headers.Authorization).toBe("Bearer at-123");

    // An uncompletion made elsewhere, its frame split across two chunks.
    const text = frame("nestquest_quest_uncompleted", {
      child_id: 1,
      child_name: "Declan",
      instance_id: 12,
      quest_title: "Make bed",
      window: "morning",
      due_date: "2026-09-23",
      due_time: null,
      occurred_at: "2026-09-23T12:00:00Z",
    });
    streams[0].push(text.slice(0, 25));
    streams[0].push(text.slice(25));

    await waitFor(() => expect(calls("/api/v1/admin/snapshot")).toHaveLength(2));
    await waitFor(() => expect(within(screen.getByRole("list", { name: "To do" })).getByTestId("task-12")).toBeTruthy());
    // Refreshed in place: the loading state never replaced the view.
    expect(screen.queryByTestId("today-loading")).toBeNull();

    const signal = init.signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    await waitFor(() => expect(streams[0].cancelled()).toBe(true));
  });
});

describe("TodayTab in the stored application timezone", () => {
  function renderWithZone(timezone: string, effective_timezone = timezone) {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        String(url).endsWith("/api/v1/admin/settings")
          ? jsonResponse({ timezone, effective_timezone })
          : jsonResponse(SNAPSHOT),
      ),
    );
    render(
      <AppTimezoneProvider>
        <TodayTab />
      </AppTimezoneProvider>,
    );
  }

  beforeAll(() => {
    // The browser runs in UTC; the household lives in Auckland (UTC+12 on Sep 23).
    vi.stubEnv("TZ", "UTC");
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    sessionStorage.clear();
    storeTokens({ access_token: "at-123", expires_in: 600 });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the completion clock in the stored zone, not the browser's", async () => {
    renderWithZone("Pacific/Auckland");
    const completed = await screen.findByTestId("task-12");
    // 11:04 UTC is 11:04 PM in Auckland.
    expect(completed.textContent).toContain("Completed 11:04 PM");
    // The header's day is the API's household-local today_iso, as-is.
    expect(screen.getByText("Wednesday, September 23")).toBeTruthy();
  });

  it("an empty stored zone shows the clock in the API host's published zone", async () => {
    renderWithZone("", "Pacific/Auckland");
    const completed = await screen.findByTestId("task-12");
    expect(completed.textContent).toContain("Completed 11:04 PM");
  });

  it("only an API that publishes no zone leaves the browser's local clock", async () => {
    renderWithZone("", "");
    const completed = await screen.findByTestId("task-12");
    expect(completed.textContent).toContain("Completed 11:04 AM");
  });
});
