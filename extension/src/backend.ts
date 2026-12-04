import * as cp from "child_process";
import * as http from "http";

export type Row = [string, number | null, number | null, string];
export interface Hunk { header: string; rows: Row[] }
export interface DiffFile { path: string; old: string; status: string; hunks: Hunk[]; head?: Record<string, number> }

export interface DraftComment {
  n: string; location: string; context: string; body: string; posted?: string; staged: boolean;
  cites?: { label: string; path: string; lines: string }[];
}
export interface ThreadDraft {
  id: string; verdict: string; finding: string; url: string; body: string;
  resolve: boolean; explicit: boolean; reply: string; suggestion: string;
}
export interface Section<T> { target: string; commit: string; version: string; items: T[] }
export interface PrInfo {
  title: string; url: string; author: string; base: string; head: string; files: number;
  additions: number | null; deletions: number | null; description: string; summary: string;
}
export interface State {
  comments: (Section<DraftComment> & { hidden: string[] }) | null;
  threads: Section<ThreadDraft> | null;
  pr: PrInfo | null;
  diff: { version: string } | null;
}

export interface GhComment { author: string; body: string; time: string; url: string; pending: boolean }
export interface GhThread {
  id: string; path: string; line: number | null; start: number | null; original: number | null; side: string;
  resolved: boolean; outdated: boolean; comments: GhComment[];
}
export interface GhCommit { sha: string; title: string; body: string; time: string; author: string; additions: number; deletions: number }
export interface GhConversation { kind: string; author: string; body: string; time: string; url: string; state?: string }
export interface GitHubState {
  enabled: boolean; error?: string; head?: string;
  pr?: { commits: GhCommit[]; conversation: GhConversation[]; threads: GhThread[]; truncated: string[]; viewer?: string;
    // Avatar URLs by login, for everyone the page names.
    avatars?: Record<string, string> };
  seen?: Record<string, { state: string; seen: string | null }>;
}

export interface ChatMessage {
  role: "user" | "assistant"; about: string; text: string; time: number;
  mode?: "fix" | "commit" | null; status?: "answered" | "working" | "queued" | null;
  // When the agent took the question, in seconds.
  claimed?: number | null;
}
export interface ChatState { messages: ChatMessage[]; listening: boolean; answering: boolean; queued: number }

// review_app.py already parses and writes the review's files, talks to GitHub and keeps the
// question queue; the extension is only another client of its local server.
export class Backend {
  private port = 0;
  private token = "";
  url = "";

  constructor(readonly dir: string, private readonly script: string) {}

  async start(): Promise<void> {
    const url = await new Promise<string>((resolve, reject) => {
      // Detached so the server outlives a reloaded window; it stops itself once nothing pings it.
      const child = cp.spawn("python3", ["-I", this.script, this.dir, "--no-open"], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const done = (value?: string, error?: Error) => {
        child.stdout.removeAllListeners();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        if (value) resolve(value); else reject(error);
      };
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        const line = out.split("\n")[0];
        if (out.includes("\n") && line.startsWith("http")) done(line.trim());
      });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      child.on("error", (error) => done(undefined, error));
      child.on("exit", (code) => {
        if (code) done(undefined, new Error(err.trim() || `review_app.py exited with ${code}`));
      });
    });
    this.url = url;
    const parsed = new URL(url);
    this.port = Number(parsed.port);
    this.token = parsed.searchParams.get("t") || "";
  }

  private once<T>(method: string, path: string, body?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const request = http.request({
        host: "127.0.0.1",
        port: this.port,
        path,
        method,
        headers: {
          "X-Review-Token": this.token,
          ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}),
        },
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          let parsed: any;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
          } catch {
            return reject(new Error(`${path}: not JSON (${response.statusCode})`));
          }
          if ((response.statusCode || 500) >= 400) {
            const error: any = new Error(parsed?.error || `${path}: ${response.statusCode}`);
            error.status = response.statusCode;
            return reject(error);
          }
          resolve(parsed as T);
        });
      });
      request.on("error", reject);
      request.setTimeout(60000, () => request.destroy(new Error(`${path}: timed out`)));
      if (data) request.write(data);
      request.end();
    });
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    try {
      return await this.once<T>(method, path, body);
    } catch (error: any) {
      // The server stops 10 minutes after its last request; start it again and retry once.
      if (error?.code !== "ECONNREFUSED" && error?.status !== 403) throw error;
      await this.start();
      return this.once<T>(method, path, body);
    }
  }

  state() { return this.call<State>("GET", "/api/state"); }
  diff() { return this.call<{ version: string; files: DiffFile[] }>("GET", "/api/diff"); }
  github() { return this.call<GitHubState>("GET", "/api/github"); }
  commit(sha: string) {
    return this.call<{ sha: string; files: DiffFile[] }>("GET", `/api/commit?sha=${encodeURIComponent(sha)}`);
  }
  delta(path: string) {
    return this.call<{ since: string; files: DiffFile[] }>("GET", `/api/delta?path=${encodeURIComponent(path)}`);
  }
  chat() { return this.call<ChatState>("GET", "/api/chat"); }
  ping() { return this.call<{ ok: boolean }>("GET", "/api/ping"); }
  ask(text: string, about: string, mode?: "fix" | "commit", checkout?: string) {
    return this.call<ChatState>("POST", "/api/chat", { text, about, mode, checkout });
  }
  // resolve: true resolves the thread, false reopens it, undefined leaves it.
  reply(thread: string, body: string, resolve?: boolean) {
    return this.call<{ url: string | null; resolved: boolean | null }>("POST", "/api/reply", { thread, body, resolve });
  }
  seen(path: string, viewed: boolean) { return this.call<unknown>("POST", "/api/seen", { path, viewed }); }
  save(change: unknown) { return this.call<State>("POST", "/api/save", change); }
}
