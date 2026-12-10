import SwiftUI

// Two panes on a wide screen (an unfolded iPhone Duo, an iPad): the list of
// chats or mail on the left, the open one on the right. The same paths drive
// both layouts, so folding the phone mid-chat drops back to a stack with the
// chat on top, and unfolding puts it beside the list again.

/// The screen a route opens, in a pushed stack page or the right-hand pane.
struct RouteDestination: View {
    @Environment(Session.self) private var session
    @Environment(AppModel.self) private var app
    let route: Route

    var body: some View {
        switch route {
        case .thread(let id): ThreadView(session: session, threadId: id).id(id)
        // Once its first send made it a chat, a rebuilt page opens that chat.
        case .newChat(let folderId):
            ThreadView(session: session, threadId: app.newChatThread, folderId: folderId).id(app.newChatPage)
        case .folder(let id): ChatFolderView(folderId: id)
        case .mail(let id): MailConversationView(conversationId: id)
        }
    }
}

/// A list row that opens a chat or mail: pushed in the stack layout, shown
/// in the right-hand pane (and highlighted while it is) in the split layout.
struct RouteLink<Label: View>: View {
    @Environment(AppModel.self) private var app
    let route: Route
    @ViewBuilder var label: () -> Label

    var body: some View {
        if app.splitLayout {
            Button { app.select(route) } label: {
                HStack(spacing: 0) {
                    label()
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .listRowBackground(app.selected(route) ? Color.accentColor.opacity(0.15) : nil)
            .accessibilityAddTraits(app.selected(route) ? .isSelected : [])
        } else {
            NavigationLink(value: route) { label() }
        }
    }
}

/// The compose buttons. Side by side (unfolded, iPad) New chat and New mail
/// both sit on the right-hand pane, the open chat or mail or the empty
/// placeholder, where a thumb reaches them. On a phone-width screen only the
/// list carries one, for its own tab, like before the split layout: an open
/// chat or mail keeps its top bar to Back and its own actions.
struct ComposeButtons: ToolbarContent {
    @Environment(AppModel.self) private var app
    /// The chat folder on screen (nil: the one the chat path is in): a new
    /// chat started here is filed into it.
    var folderId: String?

    var body: some ToolbarContent {
        if app.splitLayout || app.tab == .mail {
            ToolbarItem(placement: .topBarTrailing) {
                Button { app.composingMail = true } label: {
                    Image(systemName: app.splitLayout ? "envelope.badge.plus" : "square.and.pencil")
                }
                .accessibilityLabel("New mail")
            }
        }
        if app.splitLayout || app.tab != .mail {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    if app.tab == .chats { app.select(.newChat(folderId: folderId ?? app.chatFolderId)) } else { app.open(.newChat(folderId: nil)) }
                } label: { Image(systemName: "square.and.pencil") }
                    .accessibilityLabel("New chat")
            }
        }
    }
}

/// The right-hand pane: the selected chat or mail, or a placeholder.
struct SplitDetail: View {
    @Environment(AppModel.self) private var app
    let route: Route?
    let empty: String
    let systemImage: String

    var body: some View {
        NavigationStack {
            if let route {
                RouteDestination(route: route)
            } else {
                ContentUnavailableView(empty, systemImage: systemImage)
                    .toolbar { ComposeButtons() }
            }
        }
        // A fresh page per selection: its scroll position, store and draft.
        // A second New chat is the same route, so its tap count tells it apart.
        .id(Key(route: route, newChat: route.map { if case .newChat = $0 { app.newChatPage } else { 0 } } ?? 0))
    }

    private struct Key: Hashable {
        let route: Route?
        let newChat: Int
    }
}

extension View {
    /// The list pane's frame in a split layout: always shown, never collapsed
    /// behind a sidebar button.
    func splitSidebar() -> some View {
        self
            .navigationSplitViewColumnWidth(min: 280, ideal: 340, max: 420)
            .toolbar(removing: .sidebarToggle)
    }
}
