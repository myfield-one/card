export type CardSyncIssue = "authorization" | "connection" | "incomplete";

export type CardSyncPresentation =
  | { kind: "local"; icon: "local"; action: "connect"; actionEnabled: boolean; disconnectEnabled: false }
  | { kind: "offline" | "syncing" | "synced"; icon: "alert" | null; action: "sync"; actionEnabled: boolean; disconnectEnabled: true }
  | { kind: "reconnect"; icon: "alert"; action: "connect"; actionEnabled: true; disconnectEnabled: true }
  | { kind: "error"; icon: "alert"; action: "sync"; actionEnabled: true; disconnectEnabled: true };

export function deriveCardSyncPresentation(input: {
  configured: boolean;
  online: boolean;
  busy: boolean;
  issue: CardSyncIssue | null;
  synchronized: boolean;
}): CardSyncPresentation {
  const { configured, online, busy, issue, synchronized } = input;
  if (!configured) {
    return { kind: "local", icon: "local", action: "connect", actionEnabled: online && !busy, disconnectEnabled: false };
  }
  if (!online) {
    return { kind: "offline", icon: "alert", action: "sync", actionEnabled: false, disconnectEnabled: true };
  }
  if (busy) {
    return { kind: "syncing", icon: null, action: "sync", actionEnabled: false, disconnectEnabled: true };
  }
  if (issue === "authorization") {
    return { kind: "reconnect", icon: "alert", action: "connect", actionEnabled: true, disconnectEnabled: true };
  }
  if (issue) {
    return { kind: "error", icon: "alert", action: "sync", actionEnabled: true, disconnectEnabled: true };
  }
  return { kind: synchronized ? "synced" : "syncing", icon: null, action: "sync", actionEnabled: synchronized, disconnectEnabled: true };
}
