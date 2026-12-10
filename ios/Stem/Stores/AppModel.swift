import Foundation
import Observation
import SwiftUI

enum AppTab: Hashable { case mail, chats, settings }

/// Where a notification tap or deep link wants to go.
enum Route: Hashable {
    case thread(String)
    /// A draft filed into the folder once it becomes a chat; nil = top level.
    case newChat(folderId: String?)
    case folder(String)
    case mail(String)
}

extension Route {
    var isFolder: Bool { if case .folder = self { true } else { false } }

    /// One line per route, for keeping the open screens across launches.
    var saved: String {
        switch self {
        case .thread(let id): "thread:\(id)"
        case .newChat(let folderId): "new:\(folderId ?? "")"
        case .folder(let id): "folder:\(id)"
        case .mail(let id): "mail:\(id)"
        }
    }

    init?(saved: String) {
        guard let sep = saved.firstIndex(of: ":") else { return nil }
        let id = String(saved[saved.index(after: sep)...])
        switch saved[..<sep] {
        case "thread" where !id.isEmpty: self = .thread(id)
        case "new": self = .newChat(folderId: id.isEmpty ? nil : id)
        case "folder" where !id.isEmpty: self = .folder(id)
        case "mail" where !id.isEmpty: self = .mail(id)
        default: return nil
        }
    }

    /// `stem://chat/<threadId>` / `stem://mail/<conversationId>`, the links
    /// read_past_chat gives the model for earlier chats; nil for anything else.
    static func inAppLink(_ url: URL) -> Route? {
        guard url.scheme?.lowercased() == "stem", let host = url.host?.lowercased() else { return nil }
        let id = url.pathComponents.filter { $0 != "/" }.first ?? ""
        guard id.range(of: "^[0-9A-Za-z-]{4,64}$", options: .regularExpression) != nil else { return nil }
        switch host {
        case "chat": return .thread(id)
        case "mail": return .mail(id)
        default: return nil
        }
    }
}

/// Root state: the pairing, and once paired the session every screen shares.
@MainActor @Observable
final class AppModel {
    private(set) var session: Session?
    var tab: AppTab = .chats { didSet { saveScreens() } }
    var chatPath: [Route] = [] { didSet { saveScreens() } }
    var mailPath: [Route] = [] { didSet { saveScreens() } }
    /// The chat the open New chat page became once its first send started
    /// it. The route stays `.newChat` (swapping it would rebuild the page
    /// mid-reply), so a page rebuilt later — the layout switching between
    /// stack and split on rotating, folding or unfolding — opens this chat
    /// instead of an empty New chat.
    var newChatThread: String? { didSet { saveScreens() } }
    /// Bumped by every New chat tap. The route alone can't tell two New chat
    /// pages apart, so pressing New chat on a New chat page that already
    /// became a chat would keep that page; this makes it a fresh one.
    private(set) var newChatPage = 0
    /// Wide screen (unfolded phone, iPad): the list and the open chat or mail
    /// side by side. Set by MainTabs from the horizontal size class.
    var splitLayout = false
    /// The New mail sheet, opened from either list.
    var composingMail = false
    /// A `stem://pair` link opened while the pair screen wasn't up yet.
    var pendingPairLink: (serverUrl: String, code: String)?
    /// The APNs token, kept until a session exists to register it with.
    @ObservationIgnored var pushToken: String?

    init() {
        if let creds = CredentialStore.load() {
            session = Session(creds: creds)
            restoreScreens()
        }
    }

    // MARK: Open screens across launches

    /// iOS ends a backgrounded app whenever it wants memory; coming back
    /// should still show the chat or mail that was open, not the list.
    private static let screensKey = "stem.openScreens"
    @ObservationIgnored private var restoring = false

    private func saveScreens() {
        guard !restoring else { return }
        guard session?.isDemo == false else {
            UserDefaults.standard.removeObject(forKey: Self.screensKey)
            return
        }
        let chats = chatPath.map { route -> String in
            if case .newChat = route, let t = newChatThread { return Route.thread(t).saved }
            return route.saved
        }
        let screens: [String: [String]] = [
            "tab": [tab == .mail ? "mail" : tab == .settings ? "settings" : "chats"],
            "chats": chats,
            "mail": mailPath.map(\.saved),
        ]
        UserDefaults.standard.set(screens, forKey: Self.screensKey)
    }

    private func restoreScreens() {
        guard let screens = UserDefaults.standard.dictionary(forKey: Self.screensKey) as? [String: [String]] else { return }
        restoring = true
        defer { restoring = false }
        switch screens["tab"]?.first {
        case "mail": tab = .mail
        case "settings": tab = .settings
        default: tab = .chats
        }
        chatPath = (screens["chats"] ?? []).compactMap(Route.init(saved:))
        mailPath = (screens["mail"] ?? []).compactMap(Route.init(saved:))
    }

    func paired(_ creds: Credentials) {
        CredentialStore.save(creds)
        session?.close()
        session = Session(creds: creds)
        registerPush()
    }

    /// "Try the demo" on the pair screen: the same app over sample data, held
    /// in memory by a stand-in server. Nothing is stored, nothing is paired.
    func startDemo() {
        session?.close()
        chatPath = []
        mailPath = []
        newChatThread = nil
        tab = .chats
        session = Session(client: StemClient(demo: DemoServer()))
    }

    func unpair() {
        guard let s = session else { return }
        if s.isDemo {
            // Leaving the demo: forget it, but there's no pairing to revoke or clear.
            s.close()
            session = nil
            DraftStore.clearAll()
            chatPath = []
            mailPath = []
            newChatThread = nil
            return
        }
        let client = s.client
        let id = s.client.creds.deviceId
        Task { try? await client.run("devices:revoke", [.string(id)]) }
        s.close()
        session = nil
        CredentialStore.clear()
        DraftStore.clearAll()
        ChatListStore.clearCache()
        chatPath = []
        mailPath = []
        newChatThread = nil
    }

    func registerPush() {
        guard let token = pushToken, let client = session?.client, client.demo == nil else { return }
        Task { try? await client.run("devices:registerPush", [.string(token), "ios"]) }
    }

    func open(_ route: Route) {
        switch route {
        case .mail:
            tab = .mail
            mailPath = [route]
        case .thread, .newChat, .folder:
            if case .newChat = route { newChatThread = nil; newChatPage += 1 }
            tab = .chats
            chatPath = [route]
        }
    }

    /// Split layout: show this chat or mail in the right-hand pane, keeping
    /// the chat folder the list is in.
    func select(_ route: Route) {
        switch route {
        case .mail: mailPath = [route]
        case .thread, .newChat:
            if case .newChat = route { newChatThread = nil; newChatPage += 1 }
            chatPath = chatPath.filter(\.isFolder) + [route]
        case .folder: chatPath = chatPath.filter(\.isFolder) + [route] + (chatSelection.map { [$0] } ?? [])
        }
    }

    /// The chat on the right in the split layout (the stack's top chat page).
    var chatSelection: Route? { chatPath.last { !$0.isFolder } }
    var mailSelection: Route? { mailPath.last }
    /// The chat folder the Chats tab is in (nil: the top level).
    var chatFolderId: String? {
        if case .folder(let id) = chatPath.last(where: \.isFolder) { return id }
        return nil
    }

    func selected(_ route: Route) -> Bool {
        if case .mail = route { return mailSelection == route }
        return chatSelection == route
    }

    /// A `stem://pair` link never pairs by itself: anything can open one (a web
    /// page, a link in a reply), and pairing to a stranger's server would send
    /// them every message. It only fills in the pair screen, or asks first.
    func handle(url: URL) {
        guard let link = PairLink.parse(url) else { return }
        pendingPairLink = link
    }

    /// Already paired and the user confirmed the link: switch only once the
    /// new code is accepted, so a bad or expired link leaves the pairing alone.
    func switchServer(to link: (serverUrl: String, code: String)) async -> String? {
        if let problem = PairLink.validate(link.serverUrl) { return problem }
        guard let old = session else { return nil }
        do {
            let creds = try await StemClient.pair(serverUrl: link.serverUrl, code: link.code)
            let oldClient = old.client
            if !old.isDemo { Task { try? await oldClient.run("devices:revoke", [.string(oldClient.creds.deviceId)]) } }
            DraftStore.clearAll()
            chatPath = []
            mailPath = []
            newChatThread = nil
            paired(creds)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

}

/// Everything that lives as long as one pairing: the client, the stream,
/// and the shared lists (personas, models, approvals, composer prefs).
@MainActor @Observable
final class Session {
    let client: StemClient
    let connection: Connection
    let chats: ChatListStore
    let mail: MailStore
    let interStem: InterStemStore
    let approvals: ApprovalStore
    private(set) var personas: [Persona] = []
    private(set) var models: [ModelSummary] = []
    private(set) var webSearch = false
    /// Settings → Features → Voice chat; the server refuses a call when it is off.
    private(set) var voiceAllowed = false
    /// The server's channels (GET /channels), for features an older server lacks.
    private(set) var channels: Set<String> = []
    /// Messages sent while a reply runs wait on the server (`chats:enqueue`)
    /// instead of the composer refusing them.
    var chatQueue: Bool { channels.contains("chats:enqueue") }
    var prefs = ComposerPrefs.load()
    /// The chat on screen, so a push about it can stay quiet: its reply or
    /// approval card is already in front of the user.
    @ObservationIgnored var visibleThreadId: String?
    @ObservationIgnored private var sub: UUID?

    convenience init(creds: Credentials) { self.init(client: StemClient(creds: creds)) }

    init(client: StemClient) {
        self.client = client
        connection = Connection(client: client)
        chats = ChatListStore(client: client)
        mail = MailStore(client: client)
        interStem = InterStemStore(client: client)
        approvals = ApprovalStore(client: client)
        sub = connection.subscribe { [weak self] e in self?.on(e) }
        chats.attach(connection)
        mail.attach(connection)
        interStem.attach(connection)
        approvals.attach(connection)
        connection.start()
    }

    func close() {
        connection.stop()
    }

    /// Running "Try the demo": sample data, no server behind it.
    var isDemo: Bool { client.demo != nil }

    /// Personas a phone may start a chat as (the server refuses the others).
    var chatPersonas: [Persona] { personas.filter { $0.clients == true } }
    var mailPersonas: [Persona] { personas }

    func personaName(_ id: String) -> String {
        if id == "user" { return "You" }
        if id.hasPrefix("task:") { return "Scheduled task" }
        if id == "memory-check" { return "Memory check" }
        // Another person, by email address: the name the user gave them, if any.
        if id.contains("@") { return interStem.label(id) }
        // An agent (`<roleId>~<name>`) reads as its name and its role.
        if let sep = id.range(of: "~", options: .backwards), sep.lowerBound > id.startIndex {
            let name = String(id[sep.upperBound...])
            let roleId = String(id[..<sep.lowerBound])
            if let role = personas.first(where: { $0.id == roleId })?.name { return "\(name) (\(role))" }
            return name
        }
        // Once the list has loaded, an id it lacks is a deleted persona; its raw id means nothing.
        return personas.first { $0.id == id }?.name ?? (personas.isEmpty ? id : "Deleted persona")
    }

    var currentModel: ModelSummary? {
        models.first { $0.id == prefs.model } ?? models.first { $0.isDefault } ?? models.first
    }

    private func on(_ e: StreamEvent) {
        switch e {
        case .snapshot, .resync:
            Task { await refreshShared() }
        case .push(let channel, let payload):
            if channel == "personas:changed" { Task { await loadPersonas() } }
            if channel == "memory:checkChanged", let id = payload["checkId"]?.stringValue {
                MemoryChecks.shared.changed(id, client: client)
            }
        }
    }

    func refreshShared() async {
        if let c = try? await client.channels() { channels = Set(c) }
        await loadPersonas()
        if let m = try? await client.call("backend:listModels", as: [ModelSummary].self) {
            models = m
            if prefs.model == nil || !m.contains(where: { $0.id == prefs.model }) {
                if let s = try? await client.call("settings:get", as: ServerSettings.self) {
                    webSearch = s.webSearch.main
                    prefs.model = s.defaults?.model
                }
            }
        }
        if let s = try? await client.call("settings:get", as: ServerSettings.self) {
            webSearch = s.webSearch.main
            voiceAllowed = s.chatFeatures?.voice.map(\.allow) ?? false
        }
    }

    private func loadPersonas() async {
        if let p = try? await client.call("personas:list", as: [Persona].self) { personas = p }
    }

    // MARK: Composer settings shared with the desktop

    func selectModel(_ id: String) {
        guard let m = models.first(where: { $0.id == id }) else { return }
        prefs.model = id
        // Keep effort and speed to what the new model supports, like the desktop.
        if let e = prefs.effort, !m.supportedEfforts.contains(e) { prefs.effort = m.defaultEffort }
        if !m.hasFast { prefs.serviceTier = nil }
        prefs.save()
        Task { try? await client.run("settings:updateDefaults", [["model": .string(id)]]) }
    }

    func setWebSearch(_ on: Bool) {
        webSearch = on
        Task {
            if let s = try? await client.call("settings:updateWebSearch", [["main": .bool(on)]], as: ServerSettings.self) {
                webSearch = s.webSearch.main
            }
        }
    }

    /// The per-turn model settings, as the desktop composer sends them.
    func turnSettings() -> (model: String?, effort: String?, serviceTier: String?, format: String) {
        let m = currentModel
        var effort = prefs.effort
        if let m, let e = effort, !m.supportedEfforts.contains(e) { effort = nil }
        let tier = (m?.hasFast ?? false) ? prefs.serviceTier : nil
        return (m?.id, effort, tier, prefs.format)
    }
}

/// Model, effort, speed and format the composer sends with each turn.
/// Kept on the phone, like the desktop keeps them in localStorage.
struct ComposerPrefs: Codable, Equatable {
    var model: String?
    var effort: String?
    var serviceTier: String?
    var format = "mdx"

    private static let key = "stem.composerPrefs"

    static func load() -> ComposerPrefs {
        guard let d = UserDefaults.standard.data(forKey: key),
              let p = try? JSONDecoder().decode(ComposerPrefs.self, from: d) else { return ComposerPrefs() }
        return p
    }

    func save() {
        if let d = try? JSONEncoder().encode(self) { UserDefaults.standard.set(d, forKey: Self.key) }
    }
}

enum EffortLabel {
    static func text(_ e: String) -> String {
        ["off": "Off", "low": "Low", "medium": "Medium", "high": "High", "xhigh": "X-High", "minimal": "Minimal"][e] ?? e.capitalized
    }
}
