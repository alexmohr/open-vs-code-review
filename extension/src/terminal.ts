import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { apiGet } from "./opencode";

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    cp.execFile(command, args, { maxBuffer: 8 << 20, timeout: 10000 }, (error, stdout) => resolve(error ? "" : stdout));
  });
}

// opencode has no API for which session a TUI shows, and a TUI started as plain `opencode` does
// not say. What can be seen for sure: a TUI started for the session, as this extension starts
// it, or the session running right now, as when its agent opened the review.
// What shows the session, or "" when nothing seen does.
export async function isOpen(command: string, session: string): Promise<string> {
  const processes = (await run("ps", ["-axww", "-o", "pid=,args="])).split("\n");
  const tui = processes.find((line) => /(^|\/)opencode\s/.test(line) && line.includes(session));
  if (tui) return `pid ${tui.trim().split(/\s+/)[0]}`;
  const active = await apiGet(command, "/api/session/active").catch(() => ({}));
  return active?.data?.[session] ? "running" : "";
}

function resolve(binary: string): string {
  if (binary.includes("/")) return binary;
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    const candidate = path.join(dir, binary);
    if (fs.existsSync(candidate)) return candidate;
  }
  return binary;
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Through the user's login shell, so opencode gets the same environment as in a terminal they
// open themselves.
export function open(command: string, session: string, directory: string, log: (line: string) => void): void {
  const terminal = vscode.workspace.getConfiguration("review").get<string>("terminal") || "kitty";
  const shell = process.env.SHELL || "/bin/zsh";
  const line = `cd ${quote(directory)} && exec ${quote(resolve(command))} -s ${quote(session)}`;
  const spawn = (file: string, args: string[]) => {
    log(`terminal: ${file} ${args.join(" ")}`);
    const child = cp.spawn(file, args, { detached: true, stdio: ["ignore", "ignore", "pipe"], cwd: directory });
    let err = "";
    child.stderr?.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    child.on("error", (error) => log(`terminal: ${error.message}`));
    child.on("exit", (code) => { if (code) log(`terminal: exited ${code}: ${err.trim()}`); });
    child.unref();
  };
  if (process.platform === "darwin") {
    if (terminal === "kitty") {
      // `open -na kitty --args` starts kitty without the command; the binary takes it. The
      // instance quits with its window instead of staying in the Dock without one.
      const app = "/Applications/kitty.app/Contents/MacOS/kitty";
      spawn(fs.existsSync(app) ? app : resolve("kitty"),
        ["-o", "macos_quit_when_last_window_closed=yes", "--directory", directory, shell, "-lic", line]);
      return;
    }
    // iTerm and Terminal run a .command file in a new window.
    const script = path.join(os.tmpdir(), `review-opencode-${session}.command`);
    fs.writeFileSync(script, `#!${shell} -l\nrm -f ${quote(script)}\n${line}\n`, { mode: 0o700 });
    spawn("open", ["-a", terminal === "iterm" ? "iTerm" : "Terminal", script]);
    return;
  }
  const program = terminal === "kitty" ? "kitty" : "x-terminal-emulator";
  spawn(program, [...(program === "kitty" ? ["--directory", directory] : ["-e"]), shell, "-lic", line]);
}
