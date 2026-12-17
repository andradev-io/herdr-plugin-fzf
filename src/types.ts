export type Kind = "session" | "workspace" | "tab" | "pane" | "agent" | "project" | "claude";
export type Scope = "all" | Kind;
export const SCOPES: readonly Scope[] = ["all", "session", "workspace", "tab", "pane", "agent", "project", "claude"];
export interface Item {
  kind: Kind;
  id: string;        // unique within its kind
  label: string;     // main text, the fuzzy key starts with this
  detail: string;    // secondary text (path, parent workspace, agent state); may be empty
  target: Record<string, string>; // ids the action layer needs
}
