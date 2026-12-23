// A tool that holds its call until the test opens globalThis.__holdGate.
export default function (pi) {
	pi.registerTool({ name: "hold", label: "hold", description: "Wait", parameters: { type: "object", properties: {} },
		async execute() { await globalThis.__holdGate; return { content: [{ type: "text", text: "held" }] }; } });
}
