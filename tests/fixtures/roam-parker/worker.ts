// Test fixture: `park` sleeps until the agents plugin's `Steered` reaches its task, registered in the plugin's state as
// a `wait` of R3 will be; then answers "woke".
import { contribute, defineFacet, type JsonValue, obj } from "@earendil-works/pi-roam/v1";
import { defineDoc, defineExtension, defineSignal } from "@earendil-works/pi-roam/v1/worker";
import { defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

const AgentsDoc = defineDoc<{
	agents: { [key: string]: JsonValue };
	inputs: { [key: string]: JsonValue };
	parks: { [key: string]: string };
}>({
	kind: "tshuw.agents.state",
	version: 1,
	scope: "session",
	initial: () => ({ agents: {}, inputs: {}, parks: {} }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});
const Steered = defineSignal({ name: "tshuw.agents.steered", version: 1, schema: obj({}) });

export default defineFacet((host) => {
	contribute(host, "tshuw.agents-parker.part", (self) => {
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: "tshuw.agents-parker.tools",
				tools: [
					defineTool({
						name: "park",
						direct: true,
						description: "test",
						parameters: { type: "object", properties: {} } as never,
						// Stopped while parked: it is parked no more.
						cancel: async (_args, api, context) => {
							await api.commit(async (tx) => {
								delete (await tx.doc(AgentsDoc)).parks[String(api.taskId)];
							}, context);
						},
						execute: async (_args, api, context) => {
							if (api.wake?.reason === "signal") {
								await api.commit(async (tx) => {
									delete (await tx.doc(AgentsDoc)).parks[String(api.taskId)];
								}, context);
								return { output: [{ type: "text", text: "woke" }] };
							}
							await api.commit(async (tx) => {
								(await tx.doc(AgentsDoc)).parks[String(api.taskId)] = String(api.conversationId);
							}, context);
							return { kind: "sleep" as const, signals: [Steered.key("steer")] };
						},
					}) as never,
				],
			}),
		]);
	});
});
