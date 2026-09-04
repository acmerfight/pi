import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	AgentSessionRuntime,
	type AgentSessionServices,
	type CreateAgentSessionRuntimeFactory,
} from "../../../src/core/agent-session-runtime.ts";
import { createHarness, type Harness } from "../harness.ts";

const INTERRUPTED_TOOL_RESULT =
	"Tool execution was interrupted before its result was recorded. Completion is unknown; verify before retrying.";

describe("acmerfight/pi#23: runtime disposal during tool execution", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function createRuntime(tool: AgentTool): Promise<{ harness: Harness; runtime: AgentSessionRuntime }> {
		const harness = await createHarness({ tools: [tool] });
		harnesses.push(harness);
		const services: AgentSessionServices = {
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			modelRuntime: harness.session.modelRuntime,
			settingsManager: harness.settingsManager,
			resourceLoader: harness.session.resourceLoader,
			diagnostics: [],
		};
		const unusedFactory: CreateAgentSessionRuntimeFactory = async () => {
			throw new Error("runtime replacement is not used in this test");
		};
		return {
			harness,
			runtime: new AgentSessionRuntime(harness.session, services, unusedFactory),
		};
	}

	it("persists a tool result when abort settles within the grace period", async () => {
		let markToolStarted!: () => void;
		const toolStarted = new Promise<void>((resolve) => {
			markToolStarted = resolve;
		});
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait until aborted",
			parameters: Type.Object({}),
			execute: (_toolCallId, _params, signal) =>
				new Promise<AgentToolResult<unknown>>((_resolve, reject) => {
					markToolStarted();
					signal?.addEventListener("abort", () => setTimeout(() => reject(new Error("Operation aborted")), 10), {
						once: true,
					});
				}),
		};
		const { harness, runtime } = await createRuntime(tool);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);

		const prompt = runtime.session.prompt("run tool");
		await toolStarted;
		await runtime.dispose();
		await prompt;

		const messages = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message")
			.map((entry) => entry.message);
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(messages[2]).toMatchObject({
			role: "toolResult",
			content: [{ type: "text", text: "Operation aborted" }],
			isError: true,
		});
	});

	it("records an interrupted result when a tool ignores cancellation", async () => {
		let markToolStarted!: () => void;
		const toolStarted = new Promise<void>((resolve) => {
			markToolStarted = resolve;
		});
		let releaseTool!: (result: AgentToolResult<unknown>) => void;
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Ignore cancellation until released",
			parameters: Type.Object({}),
			execute: () =>
				new Promise<AgentToolResult<unknown>>((resolve) => {
					releaseTool = resolve;
					markToolStarted();
				}),
		};
		const { harness, runtime } = await createRuntime(tool);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);

		const prompt = runtime.session.prompt("run tool");
		await toolStarted;
		await runtime.dispose();

		const persistedMessages = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message")
			.map((entry) => entry.message);
		expect(persistedMessages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(persistedMessages[2]).toMatchObject({
			role: "toolResult",
			content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT }],
			isError: true,
		});

		releaseTool({ content: [{ type: "text", text: "completed" }], details: {} });
		await prompt;
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "message")).toHaveLength(3);
	}, 2_000);
});
