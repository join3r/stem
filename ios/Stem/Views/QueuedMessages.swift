import SwiftUI

/// Messages sent while the reply runs, waiting on the server, as compact rows
/// over the composer. Queued ones go out together as the next message when
/// the reply ends; a steered one waits for the model's next tool call.
struct QueuedMessagesView: View {
    let store: ThreadStore
    /// Edit was tapped on a queued row.
    var onEdit: (QueuedChatMessage) -> Void

    var body: some View {
        if !store.queue.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(header).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    // Held after a Stop: nothing sends it until asked.
                    if !store.busy, store.queue.contains(where: { !$0.steering }) {
                        Button { Task { await store.sendQueued() } } label: {
                            Label("Send now", systemImage: "paperplane").font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.borderless)
                    }
                }
                .padding(.horizontal, 4)
                ForEach(store.queue) { q in row(q) }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 6)
            .animation(.default, value: store.queue)
        }
    }

    private var header: String {
        let waiting = store.queue.filter { !$0.steering }.count
        if waiting == 0 { return "Steering into this reply" }
        if !store.busy { return "Queued — waiting for you to send" }
        return waiting == 1 ? "Queued — sends when the reply ends" : "\(waiting) queued — they go out together when the reply ends"
    }

    private func row(_ q: QueuedChatMessage) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: q.steering ? "arrow.turn.down.right" : "clock")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(q.steering ? Color.accentColor : .secondary)
                .symbolEffect(.pulse, isActive: q.steering)
                .frame(width: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(q.text.isEmpty ? attachmentsLabel(q) : q.text)
                    .font(.subheadline)
                    .lineLimit(2)
                    .truncationMode(.tail)
                if q.steering {
                    Text("Steering — Stem reads it at its next step")
                        .font(.caption2).foregroundStyle(.secondary)
                } else if !q.text.isEmpty, (q.attachments ?? []).count > 0 {
                    Text(attachmentsLabel(q)).font(.caption2).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 4)
            if !q.steering {
                if q.canSteer, store.busy {
                    iconButton("arrow.turn.down.right", label: "Steer now") { Task { await store.steerQueued(q.id) } }
                }
                iconButton("pencil", label: "Edit") { onEdit(q) }
                iconButton("xmark", label: "Remove") { Task { await store.removeQueued(q.id) } }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
        .overlay {
            if q.steering {
                RoundedRectangle(cornerRadius: 12).strokeBorder(Color.accentColor.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
            }
        }
        .contextMenu {
            if !q.steering {
                if q.canSteer, store.busy {
                    Button { Task { await store.steerQueued(q.id) } } label: { Label("Steer now", systemImage: "arrow.turn.down.right") }
                }
                Button { onEdit(q) } label: { Label("Edit", systemImage: "pencil") }
                Button(role: .destructive) { Task { await store.removeQueued(q.id) } } label: { Label("Remove", systemImage: "trash") }
            }
            Button { UIPasteboard.general.string = q.text } label: { Label("Copy", systemImage: "doc.on.doc") }
        }
    }

    private func attachmentsLabel(_ q: QueuedChatMessage) -> String {
        let n = (q.attachments ?? []).count
        return n == 1 ? (q.attachments?.first?.name ?? "1 attachment") : "\(n) attachments"
    }

    private func iconButton(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .semibold))
                .frame(width: 30, height: 30)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .foregroundStyle(.secondary)
        .accessibilityLabel(label)
    }
}

/// Edit a queued message's text before it goes out.
struct QueuedEditSheet: View {
    let message: QueuedChatMessage
    var onSave: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @FocusState private var focused: Bool

    init(message: QueuedChatMessage, onSave: @escaping (String) -> Void) {
        self.message = message
        self.onSave = onSave
        _text = State(initialValue: message.text)
    }

    var body: some View {
        NavigationStack {
            TextEditor(text: $text)
                .focused($focused)
                .padding(.horizontal, 12)
                .navigationTitle("Queued message")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") { onSave(text); dismiss() }
                            .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (message.attachments ?? []).isEmpty)
                    }
                }
                .onAppear { focused = true }
        }
        .presentationDetents([.medium])
    }
}
