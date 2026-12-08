import { OutputChannel, window } from "vscode";

let channel: OutputChannel | undefined;

export function log(message: string): void {
  if (!channel) {
    channel = window.createOutputChannel("OpenS1");
  }
  channel.appendLine(`[${new Date().toLocaleTimeString()}] ${message}`);
}

export function showLog(preserveFocus = true): void {
  if (!channel) {
    channel = window.createOutputChannel("OpenS1");
  }
  channel.show(preserveFocus);
}

export function disposeLog(): void {
  channel?.dispose();
  channel = undefined;
}
