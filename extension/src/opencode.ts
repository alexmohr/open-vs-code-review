import * as cp from "child_process";

export interface Session {
  id: string;
  parentID?: string;
  title?: string;
  time?: { created?: number; updated?: number };
  location?: { directory?: string };
}

// `opencode api` talks to the background server with its own credentials, so the extension never
// handles them. It does not stream events, so answers come back through chat.jsonl instead.
function api(command: string, args: string[], input?: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = cp.execFile(command, ["api", ...args], { maxBuffer: 32 << 20, timeout: 60000 },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(stderr.trim() || error.message));
        try {
          resolve(stdout.trim() ? JSON.parse(stdout) : {});
        } catch {
          reject(new Error(`opencode api ${args.join(" ")}: not JSON`));
        }
      });
    if (input !== undefined) child.stdin?.end(input);
  });
}

export function apiGet(command: string, route: string): Promise<any> {
  return api(command, ["GET", route]);
}

export async function sessionInfo(command: string, session: string): Promise<Session | undefined> {
  const out = await api(command, ["GET", `/api/session/${session}`]);
  return out?.data;
}

// Root sessions only (subagents are sessions too and would fill the server's page of 50),
// optionally only those whose title contains `search`.
export async function sessions(command: string, search?: string): Promise<Session[]> {
  // `opencode api --param` does not reach the query of a GET, so the query goes in the path.
  const query = new URLSearchParams({ parentID: "null", limit: "50", ...(search ? { search } : {}) });
  const out = await api(command, ["GET", `/api/session?${query}`]);
  const list: Session[] = Array.isArray(out?.data) ? out.data : [];
  return list.filter((session) => !session.parentID);
}

// A new root session in `directory`, for the threads of the user's own PR.
export async function create(command: string, title: string, directory: string): Promise<string> {
  const out = await api(command, ["POST", "/api/session", "--data", JSON.stringify({ title, location: { directory } })]);
  const id = out?.data?.id ?? out?.id;
  if (typeof id !== "string") throw new Error("opencode did not return a session");
  return id;
}

export interface Message {
  type: string;
  time: { created: number; completed?: number };
  content?: { type: string; text?: string; name?: string; state?: { input?: { command?: string } } }[];
}

// The session's latest messages, oldest first.
export async function messages(command: string, session: string, limit = 60): Promise<Message[]> {
  if (!/^ses_[A-Za-z0-9]+$/.test(session)) throw new Error(`not an opencode session id: ${session}`);
  const out = await api(command, ["GET", `/api/session/${session}/message?limit=${limit}`]);
  const list: Message[] = Array.isArray(out?.data) ? out.data : [];
  return list.sort((a, b) => a.time.created - b.time.created);
}

export async function prompt(command: string, session: string, text: string): Promise<void> {
  if (!/^ses_[A-Za-z0-9]+$/.test(session)) throw new Error(`not an opencode session id: ${session}`);
  // queue, not steer: a question waits until the session finishes what it is doing.
  await api(command, ["POST", `/api/session/${session}/prompt`, "--data", JSON.stringify({ text, delivery: "queue" })]);
}
