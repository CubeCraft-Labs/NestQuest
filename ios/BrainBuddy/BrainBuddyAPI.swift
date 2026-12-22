import Foundation
import Security

struct RoutineChecklist: Decodable {
    let childName: String
    let currentWindow: RoutineWindow?
    let nextInstanceId: Int?
    let instances: [RoutineTask]
}

enum RoutineWindow: String, CaseIterable, Decodable {
    case morning, afternoon, evening

    var title: String { rawValue.capitalized }
}

struct RoutineTask: Decodable, Identifiable {
    let id: Int
    let title: String
    let window: RoutineWindow
    let dueTime: String?
    let state: String

    var isComplete: Bool { state == "completed" }
}

enum BuddyError: LocalizedError {
    case unpaired
    case pairingCode
    case request
    case deviceStorage

    var errorDescription: String? {
        switch self {
        case .unpaired: "Ask a parent to pair this device again."
        case .pairingCode: "That code is invalid or expired. Ask a parent for a new one."
        case .request: "Brain Buddy couldn’t reach the checklist. Try again."
        case .deviceStorage: "The device couldn’t save its pairing. Ask a parent for a new code."
        }
    }
}

struct BrainBuddyAPI {
    private let baseURL: URL
    private let session: URLSession

    init(
        baseURL: URL = URL(string: "https://nestquest.cubecraftlabs.com")!,
        session: URLSession = URLSession(configuration: .ephemeral)
    ) {
        self.baseURL = baseURL
        self.session = session
    }

    private struct Pairing: Encodable {
        let code: String
        let deviceName: String
    }

    private struct PairedDevice: Decodable { let token: String }

    func pair(code: String, deviceName: String) async throws -> String {
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        let body = try encoder.encode(Pairing(code: code, deviceName: deviceName))
        let data = try await request("pair", method: "POST", body: body)
        return try JSONDecoder().decode(PairedDevice.self, from: data).token
    }

    func checklist(token: String) async throws -> RoutineChecklist {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let data = try await request("checklist", token: token)
        return try decoder.decode(RoutineChecklist.self, from: data)
    }

    func complete(task: RoutineTask, token: String) async throws {
        _ = try await request("instances/\(task.id)/complete", method: "POST", token: token)
    }

    private func request(
        _ endpoint: String,
        method: String = "GET",
        token: String? = nil,
        body: Data? = nil
    ) async throws -> Data {
        let prefix = baseURL.appendingPathComponent("api").appendingPathComponent("v1")
            .appendingPathComponent("brain-buddy")
        let url = endpoint.split(separator: "/").reduce(prefix) { url, component in
            url.appendingPathComponent(String(component))
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpMethod = method
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if body != nil {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let token {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw BuddyError.request }
        switch http.statusCode {
        case 200..<300: return data
        case 401: throw BuddyError.unpaired
        case 400 where endpoint == "pair": throw BuddyError.pairingCode
        default: throw BuddyError.request
        }
    }
}

struct BuddyKeychain {
    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "com.cubecraftlabs.brainbuddy",
            kSecAttrAccount as String: "paired-device",
        ]
    }

    func token() -> String? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func save(_ token: String) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: Data(token.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        if status == errSecItemNotFound {
            let item = query.merging(attributes) { _, new in new }
            if SecItemAdd(item as CFDictionary, nil) == errSecSuccess { return }
        }
        throw BuddyError.deviceStorage
    }

    func clear() {
        SecItemDelete(query as CFDictionary)
    }
}
