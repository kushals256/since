import { execFile } from "node:child_process";

/** Native macOS notification via osascript (no dependencies). No-op elsewhere. */
export function notifyMac(title: string, message: string, subtitle?: string): void {
  if (process.platform !== "darwin") return;
  const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').slice(0, 200)}"`;
  const script = `display notification ${q(message)} with title ${q(title)}${subtitle ? ` subtitle ${q(subtitle)}` : ""}`;
  execFile("osascript", ["-e", script], () => {});
}
