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

function realpath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

async function cwd(pid: string): Promise<string> {
  if (process.platform === "linux") return realpath(`/proc/${pid}/cwd`);
  const out = await run("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]);
  return out.split("\n").find((line) => line.startsWith("n"))?.slice(1) || "";
}

// What shows the session, or "" when nothing seen does. opencode has no API for which session a
// TUI shows, so one started without naming a session counts when it runs in the session's
// directory: a second terminal is worse than a missing one, which the user can still ask for.
export async function isOpen(command: string, session: string, directory: string): Promise<string> {
  const processes = (await run("ps", ["-axww", "-o", "pid=,tty=,args="])).split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/))
    .filter((match): match is RegExpMatchArray => !!match);
  // The quote matches the terminal started here while its shell has not yet run opencode.
  const named = processes.find(([, , , args]) => /(^|\/|')opencode'?\s/.test(args) && args.includes(session));
  if (named) return `pid ${named[1]}`;
  const active = await apiGet(command, "/api/session/active").catch(() => ({}));
  if (active?.data?.[session]) return "running";
  for (const [, pid, tty, args] of processes) {
    // No subcommand (serve, api, run) and no other session named.
    if (tty.startsWith("?") || !/^(\S*\/)?opencode(\s+-.*)?$/.test(args) || /\s(-s|--session)\b/.test(args)) continue;
    if (await cwd(pid) === realpath(directory)) return `pid ${pid} in ${directory}`;
  }
  return "";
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
