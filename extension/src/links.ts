import * as crypto from "crypto";

export const COMMANDS = ["review.openDiff", "review.openBlob", "review.openRange", "review.openDiscussion", "review.openStandard"];

export interface LinkContext { slug: string; number: string; host: string; paths: string[] }

export function command(name: string, args: unknown[]): string {
  return `command:${name}?${encodeURIComponent(JSON.stringify(args))}`;
}

// GitHub links into the PR become commands that open the same thing in the editor: the diff of a
// file at a line, a file at a commit, the changes between two commits, a review thread. Others
// stay links to GitHub.
export function localize(markdown: string, context: LinkContext): string {
  if (!context.slug) return markdown;
  const hashes = new Map(context.paths.map((p) => [crypto.createHash("sha256").update(p).digest("hex"), p]));
  const base = `https://${context.host}/${context.slug}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pr = `${base}/pull/${context.number}`;
  const url = new RegExp(`\\]\\((${base}/[^)\\s]+)\\)`, "g");
  return markdown.replace(url, (whole, link: string) => {
    let match = new RegExp(`^${pr}/(?:files|changes)#diff-([0-9a-f]{64})(?:[RL](\\d+))?`).exec(link);
    if (match) {
      const file = hashes.get(match[1]);
      return file ? `](${command("review.openDiff", [file, match[2] ? Number(match[2]) : undefined])})` : whole;
    }
    match = new RegExp(`^${pr}/(?:files|changes)/([0-9a-f]{7,40})\\.\\.([0-9a-f]{7,40})`).exec(link);
    if (match) return `](${command("review.openRange", [match[1], match[2]])})`;
    match = new RegExp(`^${base}/blob/([0-9a-f]{7,40})/([^#?]+)(?:#L(\\d+))?`).exec(link);
    if (match) return `](${command("review.openBlob", [match[1], decodeURIComponent(match[2]), match[3] ? Number(match[3]) : undefined])})`;
    match = new RegExp(`^${pr}(?:/files)?#discussion_r(\\d+)`).exec(link);
    if (match) return `](${command("review.openDiscussion", [match[1], link])})`;
    return whole;
  });
}
