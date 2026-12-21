import { useState } from "react";
import buddy from "../../custom_components/nestquest/www/brain-buddy.webp";
import "./App.css";
import { TransitionsProvider } from "./api/useTransitions";
import DefinitionsTab from "./definitions/DefinitionsTab";
import { TaskGlyph } from "./definitions/glyphs";
import HistoryTab from "./history/HistoryTab";
import ScheduleTab from "./schedule/ScheduleTab";
import SettingsScreen from "./settings/SettingsScreen";
import { AppTimezoneProvider } from "./time/AppTimezone";
import TodayTab from "./today/TodayTab";
import { ActivityGlyph, HomeGlyph, SettingsGlyph } from "./today/glyphs";

const sections = [
  { id: "today", label: "Today", Icon: HomeGlyph },
  { id: "routines", label: "Routines", Icon: TaskGlyph },
  { id: "activity", label: "Activity", Icon: ActivityGlyph },
] as const;

type Section = (typeof sections)[number]["id"];
type RoutineView = "tasks" | "presence";

export default function App() {
  const [section, setSection] = useState<Section>("today");
  const [routine, setRoutine] = useState<RoutineView>("tasks");
  const [startWithEditor, setStartWithEditor] = useState(false);
  const [childId, setChildId] = useState<number | undefined>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsRevision, setSettingsRevision] = useState(0);

  function openRoutine(view: RoutineView, child: number) {
    setChildId(child);
    setRoutine(view);
    setStartWithEditor(true);
    setSection("routines");
  }

  function closeSettings() {
    setSettingsOpen(false);
    setSettingsRevision((current) => current + 1);
  }

  return (
    <TransitionsProvider>
      <div className="admin-shell">
        <header className="admin-header">
          <div className="admin-header-inner">
            <h1 className="admin-brand" aria-label="Brain Buddy Admin">
              <img src={buddy} alt="" width={42} height={42} />
              <span>Brain Buddy <small>Parent app</small></span>
            </h1>
            <nav className="admin-tabbar" aria-label="Parent navigation">
              {sections.map(({ id, label, Icon }) => (
                <button key={id} type="button" className="admin-tab"
                  aria-current={section === id ? "page" : undefined}
                  onClick={() => {
                    if (section !== id) setStartWithEditor(false);
                    setSection(id);
                  }}>
                  <Icon size={18} />{label}
                </button>
              ))}
            </nav>
            <button type="button" className="admin-secondary admin-settings" onClick={() => setSettingsOpen(true)}>
              <SettingsGlyph />Settings
            </button>
          </div>
        </header>
        <AppTimezoneProvider>
          <main className="admin-panel">
            {section === "today" ? (
              <TodayTab
                initialChildId={childId}
                settingsRevision={settingsRevision}
                onSelectChild={setChildId}
                onAddTask={(child) => openRoutine("tasks", child)}
                onChangePresence={(child) => openRoutine("presence", child)}
              />
            ) : section === "routines" ? (
              <>
                <h2 className="admin-page-title">Routines</h2>
                <div className="admin-segments" role="group" aria-label="Routine views">
                  {([["tasks", "Tasks"], ["presence", "Home & away"]] as const).map(([id, label]) => (
                    <button key={id} type="button" aria-pressed={id === routine}
                      onClick={() => {
                        if (id !== routine) setStartWithEditor(false);
                        setRoutine(id);
                      }}>{label}</button>
                  ))}
                </div>
                {routine === "tasks"
                  ? <DefinitionsTab initialChildId={childId} startWithNew={startWithEditor} />
                  : <ScheduleTab initialChildId={childId} startWithOverride={startWithEditor} />}
              </>
            ) : (
              <HistoryTab />
            )}
          </main>
          {settingsOpen ? <SettingsScreen onClose={closeSettings} /> : null}
        </AppTimezoneProvider>
      </div>
    </TransitionsProvider>
  );
}
