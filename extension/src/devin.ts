import * as net from "net";
import * as os from "os";
import * as path from "path";

export interface Session { id: string; cwd: string; title?: string; updated: number; state: string }

// Devin sessions that run in its background daemon (devin --process-model=daemon) can be prompted
// by any ACP client over this socket; one in a plain terminal process has no socket to reach.
function socketPath(): string {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "devin", "cli", "daemon", "daemon.sock");
}

// One JSON-RPC line per message. Notifications the agent streams meanwhile are skipped.
class Client {
  private next = 1;
  private buffer = "";
  private waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

  private constructor(private readonly socket: net.Socket) {
    socket.setEncoding("utf-8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let end: number;
      while ((end = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        let message: any;
        try { message = JSON.parse(line); } catch { continue; }
        const entry = typeof message.id === "number" && !message.method ? this.waiting.get(message.id) : undefined;
        if (!entry) continue;
        this.waiting.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message || "devin: request failed")); else entry.resolve(message.result);
      }
    });
    const fail = (error: Error) => {
      for (const entry of this.waiting.values()) entry.reject(error);
      this.waiting.clear();
    };
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("devin: connection closed")));
  }

  static async connect(): Promise<Client> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect(socketPath());
      s.once("connect", () => resolve(s));
      s.once("error", () => reject(new Error("the Devin daemon is not running; start Devin with --process-model=daemon")));
    });
    const client = new Client(socket);
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} }, 10000);
    return client;
  }

  call(method: string, params: unknown, timeout = 60000): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = this.next++;
      const timer = timeout > 0 ? setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`devin ${method}: timed out`));
      }, timeout) : undefined;
      this.waiting.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close(): void { this.socket.destroy(); }
}

// Sessions the daemon holds in memory, newest first. Those are the ones a terminal shows.
export async function held(): Promise<Session[]> {
  const client = await Client.connect();
  try {
    const out = await client.call("session/list", {}, 15000);
    const list: any[] = Array.isArray(out?.sessions) ? out.sessions : [];
    return list
      .filter((s) => s?._meta?.["cognition.ai/daemon/sessionStatus"]?.held)
      .map((s) => ({
        id: String(s.sessionId), cwd: String(s.cwd || ""), title: s.title, updated: Date.parse(s.updatedAt) || 0,
        state: String(s._meta["cognition.ai/daemon/sessionStatus"].state || ""),
      }))
      .sort((a, b) => b.updated - a.updated);
  } finally {
    client.close();
  }
}

// Resolves when the turn the prompt starts ends: the connection stays open until then, so the
// daemon never sees the client leave mid-turn.
export async function prompt(session: string, cwd: string, text: string): Promise<void> {
  const client = await Client.connect();
  try {
    await client.call("session/load", { sessionId: session, cwd, mcpServers: [] }, 30000);
    await client.call("session/prompt", { sessionId: session, prompt: [{ type: "text", text }] }, 0);
  } finally {
    client.close();
  }
}
