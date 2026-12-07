// The tunnel client inherits its environment into the stdio child.
// Remove its credential before loading the search server or any of its dependencies.
delete process.env.CONTROL_PLANE_API_KEY;
await import("../src/server/corpusMcp.ts");
