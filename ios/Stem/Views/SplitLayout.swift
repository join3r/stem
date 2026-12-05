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
        case .newChat(let folderId): ThreadView(session: session, threadId: app.newChatThread, folderId: folderId)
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

/// New chat and New mail, side by side wherever they show: on an open chat
/// or mail (and the empty pane beside the list), and on both lists when they
/// fill the screen, so either is a tap away. Side by side they sit on the
/// right-hand pane, not the list, where a thumb reaches them.
struct ComposeButtons: ToolbarContent {
    @Environment(AppModel.self) private var app
    /// The chat folder on screen (nil: the one the chat path is in): a new
    /// chat started here is filed into it.
    var folderId: String?

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Button { app.composingMail = true } label: { Image(systemName: "envelope.badge.plus") }
                .accessibilityLabel("New mail")
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button {
                if app.tab == .chats { app.select(.newChat(folderId: folderId ?? app.chatFolderId)) } else { app.open(.newChat(folderId: nil)) }
            } label: { Image(systemName: "square.and.pencil") }
                .accessibilityLabel("New chat")
        }
    }
}

/// The right-hand pane: the selected chat or mail, or a placeholder.
struct SplitDetail: View {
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
        .id(route)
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
