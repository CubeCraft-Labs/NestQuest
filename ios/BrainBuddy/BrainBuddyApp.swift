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
    @Published private(set) var needsPairingAgain = false
    @Published private(set) var error: String?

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
            needsPairingAgain = false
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
            needsPairingAgain = true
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
    @ScaledMetric(relativeTo: .largeTitle) private var titleSize = 32
    @State private var code = ""
    @State private var deviceName = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
    @State private var winking = false

    var body: some View {
        ScrollView {
            Group {
                if model.isPaired {
                    checklistView
                } else {
                    pairingView
                }
            }
            .frame(maxWidth: 512)
            .padding(.horizontal, 24)
            .padding(.vertical, 20)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await model.refresh() }
        .background(BuddyPalette.background.ignoresSafeArea())
        .foregroundStyle(BuddyPalette.ink)
        .tint(BuddyPalette.accent)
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
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { winking = true }
            do { try await Task.sleep(for: .seconds(0.85)) }
            catch { return }
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { winking = false }
        }
    }

    private var pairingView: some View {
        VStack(spacing: 24) {
            VStack(spacing: 12) {
                wordmark.font(.title3.bold())
                robot().frame(width: 184)
                title(model.needsPairingAgain ? "Let’s reconnect." : "Your day, your pace.")
                Text(model.needsPairingAgain ? "Ask a parent for a new pairing code." : "Ask a parent for a pairing code.")
                    .font(.callout)
                    .foregroundStyle(BuddyPalette.muted)
            }
            .multilineTextAlignment(.center)

            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 7) {
                    Text("Pairing code").font(.subheadline.weight(.semibold))
                        .accessibilityHidden(true)
                    TextField("XXXX-XXXX-XXXX-XXXX", text: Binding(
                        get: { code }, set: { code = groupedCode($0) }
                    ))
                    .font(.system(.body, design: .monospaced))
                    .textContentType(.oneTimeCode)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .accessibilityLabel("Pairing code")
                    .accessibilityHint("Sixteen characters. You can paste the code.")
                    .modifier(BuddyField())
                    Text("16 characters: 0–9 and A–F. Paste or type.")
                        .font(.caption)
                        .foregroundStyle(BuddyPalette.muted)
                        .accessibilityHidden(true)
                }

                VStack(alignment: .leading, spacing: 7) {
                    Text("Device name").font(.subheadline.weight(.semibold))
                        .accessibilityHidden(true)
                    TextField("Device name", text: $deviceName)
                        .accessibilityHint("A name that helps your parent recognize this device.")
                        .modifier(BuddyField())
                    Text("A name to help your parent recognize this device.")
                        .font(.caption)
                        .foregroundStyle(BuddyPalette.muted)
                        .accessibilityHidden(true)
                }

                if let error = model.error {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(BuddyPalette.error)
                        .accessibilityAddTraits(.updatesFrequently)
                }

                Button {
                    Task {
                        await model.pair(code: code, deviceName: trimmedDeviceName)
                        if model.isPaired { code = "" }
                    }
                } label: {
                    HStack(spacing: 10) {
                        Text(model.working ? "Pairing…" : "Pair this device")
                        if model.working {
                            ProgressView().tint(.white)
                        } else {
                            Image(systemName: "arrow.right").accessibilityHidden(true)
                        }
                    }
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, minHeight: 54)
                    .padding(.horizontal, 16)
                    .background(BuddyPalette.primaryAction, in: RoundedRectangle(cornerRadius: 14))
                    .opacity(code.count != 19 || trimmedDeviceName.isEmpty ? 0.65 : 1)
                }
                .buttonStyle(.plain)
                .disabled(model.working || code.count != 19 || trimmedDeviceName.isEmpty)
            }
        }
    }

    private var trimmedDeviceName: String {
        deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func groupedCode(_ input: String) -> String {
        let digits = Array(input.uppercased().filter { "0123456789ABCDEF".contains($0) }.prefix(16))
        return stride(from: 0, to: digits.count, by: 4).map { start in
            String(digits[start..<min(start + 4, digits.count)])
        }.joined(separator: "-")
    }

    private var wordmark: some View {
        HStack(spacing: 7) {
            RoundedRectangle(cornerRadius: 3)
                .fill(BuddyPalette.accent)
                .frame(width: 8, height: 8)
                .accessibilityHidden(true)
            Text("brain buddy")
        }
        .accessibilityLabel("Brain Buddy")
    }

    private func title(_ text: String) -> some View {
        Text(text)
            .font(.system(size: titleSize, weight: .bold))
            .tracking(-0.8)
            .accessibilityAddTraits(.isHeader)
    }

    private func robot(wink: Bool = false) -> some View {
        Image(wink ? "BuddyWink" : "BuddyAttentive")
            .resizable()
            .scaledToFit()
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private var checklistView: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack {
                wordmark.font(.subheadline.bold())
                Spacer()
                Text("Today")
                    .font(.caption.weight(.semibold))
                    .textCase(.uppercase)
                    .tracking(1.2)
                    .foregroundStyle(BuddyPalette.muted)
            }
            if let checklist = model.checklist {
                title("Your day, \(checklist.childName).")
                if !checklist.instances.isEmpty {
                    progress(checklist.instances)
                }
            }
            if let error = model.error {
                retryBanner(error)
            }
            if let checklist = model.checklist {
                if checklist.instances.isEmpty {
                    emptyChecklist
                } else {
                    buddyNote(allDone: checklist.instances.allSatisfy(isComplete))
                    ForEach(RoutineWindow.allCases, id: \.self) { window in
                        let tasks = checklist.instances.filter { $0.window == window }.sorted {
                            ($0.dueTime ?? "99:99", $0.id) < ($1.dueTime ?? "99:99", $1.id)
                        }
                        if !tasks.isEmpty {
                            taskSection(window, tasks: tasks, checklist: checklist)
                        }
                    }
                }
            } else if model.error == nil {
                ProgressView("Loading today’s tasks…")
            }
        }
    }

    private func progress(_ tasks: [RoutineTask]) -> some View {
        let finished = tasks.filter(isComplete).count
        return HStack(spacing: 16) {
            ProgressView(value: Double(finished), total: Double(tasks.count))
                .accessibilityLabel("Today’s checklist")
                .accessibilityValue("\(finished) of \(tasks.count) done")
            Text("\(finished) of \(tasks.count) done")
                .font(.caption.monospacedDigit())
                .foregroundStyle(BuddyPalette.muted)
                .accessibilityHidden(true)
        }
    }

    private func buddyNote(allDone: Bool) -> some View {
        HStack(spacing: 12) {
            robot(wink: winking || allDone)
                .frame(width: 64)
                .scaleEffect(winking && !reduceMotion ? 1.08 : 1)
            Text(allDone ? "All done for today." : winking ? "One step done." : "One thing at a time.")
                .font(.callout)
                .foregroundStyle(BuddyPalette.muted)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 8)
        .overlay(alignment: .top) { Rectangle().fill(BuddyPalette.line).frame(height: 1) }
        .overlay(alignment: .bottom) { Rectangle().fill(BuddyPalette.line).frame(height: 1) }
    }

    private var emptyChecklist: some View {
        VStack(spacing: 12) {
            robot().frame(width: 144)
            Text("Nothing on your list today.")
                .font(.title3.bold())
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }

    private func retryBanner(_ error: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(error).font(.subheadline.weight(.semibold))
                if model.checklist != nil {
                    Text("Your list is still here.")
                        .font(.caption)
                        .foregroundStyle(BuddyPalette.muted)
                }
            }
            .accessibilityAddTraits(.updatesFrequently)
            Spacer(minLength: 0)
            Button {
                Task { await model.refresh() }
            } label: {
                Text(model.working ? "Trying…" : "Retry")
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 12)
                    .frame(minHeight: 44)
                    .background(BuddyPalette.tint, in: RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)
            .foregroundStyle(BuddyPalette.accent)
            .disabled(model.working)
        }
        .padding(12)
        .background(BuddyPalette.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(BuddyPalette.line) }
    }

    private func taskSection(_ window: RoutineWindow, tasks: [RoutineTask], checklist: RoutineChecklist) -> some View {
        let active = checklist.currentWindow == window
        let earlier = checklist.currentWindow.map { window.order < $0.order } ?? false
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: window.symbol).accessibilityHidden(true)
                Text(window.title).font(.headline).accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                if active || earlier {
                    Text(active ? "Now" : "Earlier")
                        .font(.caption)
                        .foregroundStyle(BuddyPalette.muted)
                }
            }
            .foregroundStyle(active ? BuddyPalette.accent : BuddyPalette.ink)
            .padding(.horizontal, 4)
            ForEach(tasks) { task in
                taskRow(task, isNext: checklist.nextInstanceId == task.id)
            }
            if !active {
                Divider().overlay(BuddyPalette.line)
            }
        }
    }

    private func isComplete(_ task: RoutineTask) -> Bool {
        task.isComplete || model.lastCheckoff == task.id
    }

    @ViewBuilder
    private func taskRow(_ task: RoutineTask, isNext: Bool) -> some View {
        if isComplete(task) {
            taskLabel(task, completed: true, highlighted: false)
                .accessibilityElement(children: .combine)
                .accessibilityValue("Completed")
        } else {
            Button {
                Task { await model.checkOff(task) }
            } label: {
                taskLabel(task, completed: false, highlighted: isNext)
            }
            .buttonStyle(.plain)
            .disabled(model.working)
            .accessibilityHint("Marks this task complete")
        }
    }

    private func taskLabel(_ task: RoutineTask, completed: Bool, highlighted: Bool) -> some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 9)
                    .fill(completed ? BuddyPalette.line : BuddyPalette.surface)
                RoundedRectangle(cornerRadius: 9)
                    .strokeBorder(highlighted ? BuddyPalette.accent : BuddyPalette.fieldLine)
                if completed {
                    Image(systemName: "checkmark")
                        .font(.caption.weight(.semibold))
                } else if model.pendingTask == task.id {
                    ProgressView()
                }
            }
            .frame(width: 28, height: 28)
            .foregroundStyle(BuddyPalette.muted)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                Text(task.title)
                    .font(.body.weight(highlighted ? .semibold : .medium))
                    .strikethrough(completed)
                    .foregroundStyle(completed ? BuddyPalette.muted : BuddyPalette.ink)
                if let dueTime = task.dueTime {
                    Text(dueTime).font(.caption).foregroundStyle(BuddyPalette.muted)
                }
            }
            Spacer(minLength: 4)
            if highlighted {
                Text("Next")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(BuddyPalette.accent)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
        .background(highlighted ? BuddyPalette.tint : .clear, in: RoundedRectangle(cornerRadius: 14))
        .overlay {
            if highlighted {
                RoundedRectangle(cornerRadius: 14).strokeBorder(BuddyPalette.accent, lineWidth: 1.5)
            }
        }
        .contentShape(Rectangle())
    }
}

private struct BuddyField: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(minHeight: 52)
            .background(BuddyPalette.surface, in: RoundedRectangle(cornerRadius: 12))
            .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(BuddyPalette.fieldLine, lineWidth: 1.5) }
    }
}

private extension RoutineWindow {
    var symbol: String {
        switch self {
        case .morning: "sun.max"
        case .afternoon: "cloud.sun"
        case .evening: "moon"
        }
    }

    var order: Int {
        switch self {
        case .morning: 0
        case .afternoon: 1
        case .evening: 2
        }
    }
}

private enum BuddyPalette {
    static let background = color(0xF8F6FC, dark: 0x211B2B)
    static let surface = color(0xFFFFFF, dark: 0x2D2538)
    static let ink = color(0x30283F, dark: 0xF4EEF9)
    static let muted = color(0x71677E, dark: 0xC2B6D1)
    static let accent = color(0x6541CE, dark: 0xC6B2FF)
    static let primaryAction = color(0x6541CE, dark: 0x6343B3)
    static let tint = color(0xEEE8FB, dark: 0x3B2D58)
    static let line = color(0xE6E0EE, dark: 0x4C405A)
    static let fieldLine = color(0xA59AAF, dark: 0x837491)
    static let error = color(0x8D3451, dark: 0xFFA8C2)

    private static func color(_ light: UInt32, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let value = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((value >> 16) & 0xff) / 255,
                green: CGFloat((value >> 8) & 0xff) / 255,
                blue: CGFloat(value & 0xff) / 255,
                alpha: 1
            )
        })
    }
}
