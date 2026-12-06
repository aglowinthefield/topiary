import XCTest
@testable import Topiary

/// Decodes card lists the way APIClient does (a plain JSONDecoder), without a server.
final class DecodingTests: XCTestCase {
    private func cards(_ values: [String], field: String = "reviewAction") throws -> [Card] {
        let items = values.enumerated().map { i, value in
            """
            {"id":"c\(i)","title":"Card \(i)","body":"","repo":"/r","status":"review","priority":0,\
            "createdAt":"2025-01-01T00:00:00.000Z","updatedAt":"2025-01-01T00:00:00.000Z","\(field)":"\(value)"}
            """
        }
        return try JSONDecoder().decode([Card].self, from: Data("[\(items.joined(separator: ","))]".utf8))
    }

    /// Every value server/board.ts sends, with its reviewActionLabels label, plus one this app doesn't know.
    func testReviewActionsDecodeWithoutFailingTheList() throws {
        let expected: [(String, ReviewAction, String?)] = [
            ("pr_ready", .pr_ready, "PR ready"),
            ("accept_findings", .accept_findings, "Accept findings"),
            ("agent_approved", .agent_approved, "Agent approved"),
            ("needs_you", .needs_you, "Needs you"),
            ("changes_requested", .changes_requested, "Changes requested"),
            ("review_stopped", .review_stopped, "Review stopped"),
            ("some_future_action", .unknown, nil),
        ]
        let decoded = try cards(expected.map(\.0))
        XCTAssertEqual(decoded.count, expected.count)
        for (card, (raw, action, label)) in zip(decoded, expected) {
            XCTAssertEqual(card.reviewAction, action, raw)
            XCTAssertEqual(card.reviewAction?.label, label, raw)
        }
    }

    /// Every value server/board.ts sends, with its reviewWaitLabels label, so one queued rerun never fails the list.
    func testReviewWaitsDecodeWithTheirLabels() throws {
        let expected: [(String, ReviewWait, String)] = [
            ("agent_review", .agent_review, "Agent reviewing"),
            ("ci_fix", .ci_fix, "CI fix queued"),
            ("github", .github, "Waiting on GitHub"),
            ("rerun_queued", .rerun_queued, "Rerun queued"),
        ]
        let decoded = try cards(expected.map(\.0), field: "reviewWait")
        XCTAssertEqual(decoded.count, expected.count)
        for (card, (raw, wait, label)) in zip(decoded, expected) {
            XCTAssertEqual(card.reviewWait, wait, raw)
            XCTAssertEqual(card.reviewWaitLabel, label, raw)
        }
    }

    /// A restart-queued start says so; a slot-queued review rerun leaves the wait to its review label.
    func testQueuedStartLabels() throws {
        func card(_ fields: String) throws -> Card {
            let json = """
            {"id":"c","title":"Card","body":"","repo":"/r","status":"review","priority":0,\
            "createdAt":"2025-01-01T00:00:00.000Z","updatedAt":"2025-01-01T00:00:00.000Z",\(fields)}
            """
            return try JSONDecoder().decode(Card.self, from: Data(json.utf8))
        }
        XCTAssertEqual(try card(#""startQueued":true,"startQueuedForSlot":false"#).startQueuedLabel, "Queued, starts after restart")
        XCTAssertEqual(try card(#""startQueued":true"#).startQueuedLabel, "Queued, starts after restart", "an older server sends no startQueuedForSlot")
        let rerun = try card(#""startQueued":true,"startQueuedForSlot":true,"reviewWait":"rerun_queued""#)
        XCTAssertEqual(rerun.startQueuedForSlot, true)
        XCTAssertNil(rerun.startQueuedLabel)
        XCTAssertEqual(rerun.reviewWaitLabel, "Rerun queued")
        XCTAssertNil(try card(#""startQueued":true,"startQueuedForSlot":true,"reviewWait":"github""#).startQueuedLabel)
        XCTAssertEqual(try card(#""startQueued":true,"startQueuedForSlot":true"#).startQueuedLabel, "Queued, starts when a run finishes")
        XCTAssertNil(try card(#""startQueued":false"#).startQueuedLabel)
    }

    /// A file past the server's display budget comes with a null patch; it must not fail the whole review.
    func testReviewDiffDecodesShownAndOmittedPatches() throws {
        let json = #"{"fingerprint":"f","files":[{"path":"a.ts","patch":"diff --git a/a.ts b/a.ts"},{"path":"b.ts","patch":null}]}"#
        let diff = try JSONDecoder().decode(ReviewDiff.self, from: Data(json.utf8))
        XCTAssertEqual(diff.fingerprint, "f")
        XCTAssertEqual(diff.files.map(\.path), ["a.ts", "b.ts"])
        XCTAssertEqual(diff.files[0].patch, "diff --git a/a.ts b/a.ts")
        XCTAssertNil(diff.files[1].patch)
    }
}
