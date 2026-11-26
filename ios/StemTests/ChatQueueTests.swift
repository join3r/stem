import XCTest
@testable import Stem

final class ChatQueueDecodingTests: XCTestCase {
    func testQueueChangedDecodes() throws {
        let json = """
        {"threadId":"t1","items":[
          {"id":"q1","threadId":"t1","text":"also this","createdAt":1764150000000,"state":"queued","canSteer":true,"deviceId":"d"},
          {"id":"q2","threadId":"t1","text":"","attachments":[{"kind":"image","name":"a.png"}],"createdAt":1764150000001,"state":"steering","canSteer":false}
        ]}
        """
        let c = try JSONDecoder().decode(ChatQueueChanged.self, from: Data(json.utf8))
        XCTAssertEqual(c.items.map(\.id), ["q1", "q2"])
        XCTAssertFalse(c.items[0].steering)
        XCTAssertTrue(c.items[1].steering)
        XCTAssertEqual(c.items[1].attachments?.first?.name, "a.png")
        XCTAssertNil(c.sent)
    }

    func testQueueChangedWithSent() throws {
        let json = """
        {"threadId":"t1","items":[],"sent":{"turnId":"turn-9","text":"a\\n\\nb","ids":["q1","q2"]}}
        """
        let c = try JSONDecoder().decode(ChatQueueChanged.self, from: Data(json.utf8))
        XCTAssertEqual(c.sent?.turnId, "turn-9")
        XCTAssertEqual(c.sent?.ids, ["q1", "q2"])
    }

    func testSteeredHistoryMessage() throws {
        let json = #"{"id":"u2","role":"user","content":"stop that","steered":true}"#
        let m = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        XCTAssertEqual(m.steered, true)
    }
}

final class ChatQueueStateTests: XCTestCase {
    private func reply(_ text: String, turn: String = "t") -> ChatMessage {
        ChatMessage(id: "assistant-\(turn)", role: "assistant", content: text, turnId: turn, runtimeTurnId: turn)
    }

    func testSteerSplitsTheReply() {
        let before = [ChatMessage(id: "u1", role: "user", content: "hi"), reply("Working on")]
        let r = ThreadStore.steer(before, turn: "t", steerId: "s1", text: "use metric")
        XCTAssertEqual(r.splitAt, 10)
        XCTAssertEqual(r.messages.map(\.id), ["u1", "assistant-t~s1", "steer-s1"])
        XCTAssertEqual(r.messages.last?.steered, true)
        XCTAssertEqual(r.messages.last?.content, "use metric")
        // The rest of the turn streams into a fresh assistant-t under it.
        XCTAssertFalse(r.messages.contains { $0.id == "assistant-t" })
    }

    func testSteerReplayIsIgnored() {
        let once = ThreadStore.steer([reply("x")], turn: "t", steerId: "s1", text: "y").messages
        let twice = ThreadStore.steer(once, turn: "t", steerId: "s1", text: "y")
        XCTAssertEqual(twice.messages, once)
        XCTAssertNil(twice.splitAt)
    }

    func testSteerBeforeAnyReplyText() {
        let r = ThreadStore.steer([ChatMessage(id: "u1", role: "user", content: "hi")], turn: "t", steerId: "s1", text: "y")
        XCTAssertNil(r.splitAt)
        XCTAssertEqual(r.messages.map(\.id), ["u1", "steer-s1"])
    }

    func testCompletedTextAfterSplit() {
        XCTAssertEqual(ThreadStore.afterSplit("Working on\n\nDone, in metric.", at: 10), "Done, in metric.")
        XCTAssertEqual(ThreadStore.afterSplit("whole", at: nil), "whole")
        XCTAssertEqual(ThreadStore.afterSplit("short", at: 10), "")
    }

    func testQueueSentAddsOneBubble() {
        let sent = ChatQueueChanged.Sent(turnId: "turn-9", text: "a\n\nb", ids: ["q1"], attachments: nil)
        let once = ThreadStore.queueSent([reply("done")], sent)
        XCTAssertEqual(once.last?.id, "local-turn-9")
        XCTAssertEqual(once.last?.optimistic, true)
        XCTAssertEqual(ThreadStore.queueSent(once, sent).count, once.count)
    }
}
