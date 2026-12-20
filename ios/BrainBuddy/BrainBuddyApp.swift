import SwiftUI
import UIKit

@MainActor
final class ChecklistModel: ObservableObject {
    @Published private(set) var isPaired: Bool
    @Published private(set) var checklist: RoutineChecklist?
    @Published private(set) var working = false
    @Published private(set) var pendingTask: Int?
    @Published private(set) var lastCheckoff: Int?
    @Published private(set) var reaction = 0
    @Published var error: String?

    private let api = BrainBuddyAPI()
    private let keychain = BuddyKeychain()
    private var token: String?

    init() {
        let saved = BuddyKeychain().token()
        token = saved
        isPaired = saved != nil
    }

    func pair(code: String, deviceName: String) async {
        guard !working else { return }
        working = true
        error = nil
        defer { working = false }
        do {
            let credential = try await api.pair(code: code, deviceName: deviceName)
            try keychain.save(credential)
            token = credential
            isPaired = true
            await read(credential)
        } catch {
            show(error, fallback: "Couldn’t pair this device. Check your connection and try again.")
        }
    }

    func refresh() async {
        guard let token, !working else { return }
        working = true
        defer { working = false }
        await read(token)
    }

    func checkOff(_ task: RoutineTask) async {
        guard let token, !working else { return }
        working = true
        pendingTask = task.id
        error = nil
        defer {
            pendingTask = nil
            working = false
        }
        do {
            try await api.complete(task: task, token: token)
            lastCheckoff = task.id
            reaction += 1
            await read(token)
        } catch {
            show(error, fallback: "Couldn’t confirm that checkoff. Refresh the list and try again.")
        }
    }

    private func read(_ credential: String) async {
        do {
            checklist = try await api.checklist(token: credential)
            lastCheckoff = nil
            error = nil
        } catch {
            show(error, fallback: "Couldn’t refresh today’s checklist. Check your connection and try again.")
        }
    }

    private func show(_ problem: Error, fallback: String) {
        if problem is CancellationError || (problem as? URLError)?.code == .cancelled { return }
        if case BuddyError.unpaired = problem {
            keychain.clear()
            token = nil
            checklist = nil
            lastCheckoff = nil
            isPaired = false
        }
        error = (problem as? BuddyError)?.errorDescription ?? fallback
    }
}

@main
struct BrainBuddyApp: App {
    var body: some Scene {
        WindowGroup { BuddyHome() }
    }
}

struct BuddyHome: View {
    @StateObject private var model = ChecklistModel()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var code = ""
    @State private var deviceName = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
    @State private var smiling = false

    private let violet = Color(red: 0.38, green: 0.21, blue: 0.62)

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    header
                    if let error = model.error {
                        Text(error)
                            .foregroundStyle(.primary)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
                            .accessibilityAddTraits(.updatesFrequently)
                    }
                    if model.isPaired {
                        checklistView
                    } else {
                        pairingView
                    }
                }
                .frame(maxWidth: 560)
                .padding(24)
                .frame(maxWidth: .infinity, alignment: .center)
            }
            .background(Color(uiColor: .systemGroupedBackground))
            .navigationTitle("Brain Buddy")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable { await model.refresh() }
        }
        .tint(violet)
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await model.refresh()
                do { try await Task.sleep(for: .seconds(10)) }
                catch { return }
            }
        }
        .task(id: model.reaction) {
            guard model.reaction > 0 else { return }
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { smiling = true }
            do { try await Task.sleep(for: .seconds(0.85)) }
            catch { return }
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { smiling = false }
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text(model.checklist.map { "\($0.childName)’s checklist" } ?? "Brain Buddy")
                    .font(.largeTitle.bold())
                    .accessibilityAddTraits(.isHeader)
                if let current = model.checklist?.currentWindow {
                    Text(current.title).font(.title3).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            BrainFace(smiling: smiling)
                .frame(width: 76, height: 62)
                .scaleEffect(smiling && !reduceMotion ? 1.08 : 1)
                .accessibilityHidden(true)
        }
    }

    private var pairingView: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Ask a parent for a pairing code from Brain Buddy settings.")
            TextField("Pairing code", text: $code)
                .textContentType(.oneTimeCode)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .textFieldStyle(.roundedBorder)
            TextField("Device name", text: $deviceName)
                .textFieldStyle(.roundedBorder)
            Button(model.working ? "Pairing…" : "Pair this device") {
                Task {
                    await model.pair(
                        code: code.trimmingCharacters(in: .whitespacesAndNewlines),
                        deviceName: deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
                    )
                    if model.isPaired { code = "" }
                }
            }
            .buttonStyle(.borderedProminent)
            .disabled(model.working || code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                      || deviceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    @ViewBuilder
    private var checklistView: some View {
        if let checklist = model.checklist {
            if checklist.instances.isEmpty {
                Text("There are no tasks for today.").foregroundStyle(.secondary)
            }
            ForEach(order(of: checklist), id: \.self) { window in
                let tasks = checklist.instances.filter { $0.window == window }.sorted {
                    ($0.dueTime ?? "99:99", $0.id) < ($1.dueTime ?? "99:99", $1.id)
                }
                if !tasks.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(window.title).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                        ForEach(tasks) { task in
                            taskRow(task, isNext: checklist.nextInstanceId == task.id)
                        }
                    }
                }
            }
        } else if model.working {
            ProgressView("Loading today’s tasks…")
        }
        if model.error != nil || model.checklist == nil {
            Button("Refresh checklist") { Task { await model.refresh() } }
                .buttonStyle(.bordered)
                .disabled(model.working)
        }
    }

    private func order(of checklist: RoutineChecklist) -> [RoutineWindow] {
        guard let active = checklist.currentWindow else { return RoutineWindow.allCases }
        return [active] + RoutineWindow.allCases.filter { $0 != active }
    }

    private func taskRow(_ task: RoutineTask, isNext: Bool) -> some View {
        let completed = task.isComplete || model.lastCheckoff == task.id
        let highlighted = isNext && !completed
        return HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                if highlighted {
                    Text("Next").font(.caption.weight(.bold)).foregroundStyle(violet)
                }
                Text(task.title).font(.headline)
                if let dueTime = task.dueTime {
                    Text(dueTime).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            if completed {
                Image(systemName: "checkmark").font(.headline).accessibilityLabel("Completed")
            } else {
                Button {
                    Task { await model.checkOff(task) }
                } label: {
                    if model.pendingTask == task.id {
                        ProgressView().frame(minWidth: 44, minHeight: 44)
                    } else {
                        Image(systemName: "circle").font(.title2)
                            .frame(minWidth: 44, minHeight: 44)
                    }
                }
                .buttonStyle(.plain)
                .disabled(model.working)
                .accessibilityLabel("Check off \(task.title)")
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(highlighted ? violet.opacity(0.15) : Color(uiColor: .secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 15))
    }
}

struct BrainFace: View {
    var smiling: Bool

    var body: some View {
        Canvas { context, _ in
            let fill = Color(red: 0.87, green: 0.70, blue: 0.93)
            let ink = Color(red: 0.34, green: 0.18, blue: 0.39)
            for lobe in [
                CGRect(x: 2, y: 24, width: 30, height: 25),
                CGRect(x: 13, y: 10, width: 29, height: 25),
                CGRect(x: 31, y: 6, width: 29, height: 30),
                CGRect(x: 48, y: 14, width: 24, height: 32),
                CGRect(x: 14, y: 24, width: 53, height: 28),
                CGRect(x: 44, y: 43, width: 12, height: 12),
            ] {
                context.fill(Path(ellipseIn: lobe), with: .color(fill))
            }
            let fold = Path { path in
                path.move(to: CGPoint(x: 39, y: 13))
                path.addQuadCurve(to: CGPoint(x: 37, y: 25), control: CGPoint(x: 32, y: 19))
                path.move(to: CGPoint(x: 53, y: 16))
                path.addQuadCurve(to: CGPoint(x: 48, y: 26), control: CGPoint(x: 57, y: 22))
            }
            context.stroke(fold, with: .color(ink.opacity(0.38)), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
            for x in [24, 48] {
                context.fill(Path(ellipseIn: CGRect(x: x, y: 30, width: 5, height: 7)), with: .color(ink))
            }
            let mouth = Path { path in
                path.move(to: CGPoint(x: 34, y: 41))
                path.addQuadCurve(to: CGPoint(x: 44, y: 41), control: CGPoint(x: 39, y: smiling ? 49 : 41))
            }
            context.stroke(mouth, with: .color(ink), style: StrokeStyle(lineWidth: 2, lineCap: .round))
        }
    }
}
