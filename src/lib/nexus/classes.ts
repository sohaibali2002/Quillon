// Permission classes for the Nexus tools, kept in a pure module so the
// manifest generator can import them without loading the AI SDK or the
// database. nx_execute is a write: the capability it runs is itself bounded by
// an attenuated grant, an approval gate for high-risk classes and the
// transaction engine's verification.

export const NX_TOOL_CLASSES: Record<string, "read" | "write" | "destructive" | "admin"> = {
  nx_connectors: "read",
  nx_negotiate: "read",
  nx_cluster_facts: "read",
  nx_mappings: "read",
  nx_drift: "read",
  nx_transactions: "read",
  nx_process_plan: "read",
  nx_events: "read",
  nx_execute: "write",
};
