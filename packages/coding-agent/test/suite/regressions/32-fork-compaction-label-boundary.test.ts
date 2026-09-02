import { describe, expect, it } from "vitest";
import { prepareCompaction } from "../../../src/core/compaction/compaction.ts";
import { type CompactionEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../../utilities.ts";
import { createHarness } from "../harness.ts";

describe("regression acmerfight/pi#32: forked compaction label boundary", () => {
	it("remaps a removed label boundary to the next copied entry", async () => {
		const harness = await createHarness();
		try {
			const session = SessionManager.create(harness.tempDir, harness.tempDir);
			session.appendMessage(userMsg("old user"));
			const oldAssistantId = session.appendMessage(assistantMsg("old assistant"));
			const labelId = session.appendLabelChange(oldAssistantId, "checkpoint");
			const keptUserId = session.appendMessage(userMsg("kept user"));
			const keptAssistantId = session.appendMessage(assistantMsg("kept assistant"));

			const preparation = prepareCompaction(session.getBranch(), {
				enabled: true,
				reserveTokens: 16_384,
				keepRecentTokens: 7,
			});
			expect(preparation?.firstKeptEntryId).toBe(labelId);

			const compactionId = session.appendCompaction(
				"summary",
				preparation!.firstKeptEntryId,
				preparation!.tokensBefore,
			);
			const postCompactionId = session.appendMessage(userMsg("after compaction"));
			const forkFile = session.createBranchedSession(postCompactionId);
			expect(forkFile).toBeDefined();

			const reopened = SessionManager.open(forkFile!, harness.tempDir);
			const compaction = reopened.getEntry(compactionId) as CompactionEntry;
			expect(compaction.firstKeptEntryId).toBe(keptUserId);
			expect(reopened.buildSessionContext().messages).toMatchObject([
				{ role: "compactionSummary", summary: "summary" },
				{ role: "user", content: "kept user" },
				{ role: "assistant", content: [{ type: "text", text: "kept assistant" }] },
				{ role: "user", content: "after compaction" },
			]);
			expect(reopened.getEntry(keptAssistantId)).toBeDefined();
		} finally {
			harness.cleanup();
		}
	});
});
