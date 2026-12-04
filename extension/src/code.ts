// The review files quote code as ```diff fences with a gutter, one line each:
// `<sign> <number right-aligned><mark> <code>`, `...` for skipped lines (build_review.py's
// excerpt_lines). They are turned into something VS Code can highlight in the code's language.

export interface Row { sign: string; number: string; mark: boolean; text: string; skip: boolean }
export interface Block { lang: string; rows: Row[] }
export type Segment = { kind: "text"; text: string } | { kind: "code"; block: Block };

const LANG: Record<string, string> = {
  rs: "rust", py: "python", ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
  mjs: "javascript", yml: "yaml", yaml: "yaml", md: "markdown", sh: "bash", bash: "bash", zsh: "bash",
  toml: "toml", json: "json", go: "go", c: "c", h: "cpp", cc: "cpp", cpp: "cpp", hpp: "cpp",
  java: "java", kt: "kotlin", cs: "csharp", rb: "ruby", swift: "swift", xml: "xml", html: "xml",
  css: "css", scss: "scss", sql: "sql", lua: "lua", qml: "qml", nix: "nix", cmake: "cmake",
  rst: "plaintext", txt: "plaintext", conf: "ini", ini: "ini", proto: "protobuf", dockerfile: "dockerfile",
};

const PATH = /([\w.\-/]+\.([A-Za-z0-9]+))(?=[:#\s)`\]]|$)/g;

export function language(before: string): string {
  let found = "";
  for (const match of before.matchAll(PATH)) {
    const lang = LANG[match[2].toLowerCase()];
    if (lang) found = lang;
  }
  return found;
}

function parse(lines: string[], lang: string): Block | undefined {
  const first = lines.map((line) => /^[+\- ] ( *\d+)[> ] /.exec(line)).find(Boolean);
  if (!first) return undefined;
  const width = first[1].length;
  const rows: Row[] = [];
  for (const line of lines) {
    const number = line.slice(2, 2 + width);
    const rest = line.slice(2 + width);
    if (!/^[+\- ]$/.test(line[0] || " ") || !/^ *\d* *$/.test(number)) return undefined;
    const skip = !number.trim() && rest.trim() === "...";
    rows.push({ sign: line[0] || " ", number: number.trim(), mark: rest[0] === ">", text: skip ? "" : rest.slice(2), skip });
  }
  return { lang, rows };
}

export function segments(markdown: string): Segment[] {
  const out: Segment[] = [];
  const fence = /^(`{3,})diff[ \t]*\n([\s\S]*?)\n\1[ \t]*$/gm;
  let at = 0;
  for (const match of markdown.matchAll(fence)) {
    const start = match.index ?? 0;
    const before = markdown.slice(Math.max(0, markdown.lastIndexOf("<!-- context -->", start)), start);
    const block = parse(match[2].split("\n"), language(before || markdown.slice(Math.max(0, start - 400), start)));
    if (!block) continue;
    if (start > at) out.push({ kind: "text", text: markdown.slice(at, start) });
    out.push({ kind: "code", block });
    at = start + match[0].length;
  }
  if (at < markdown.length) out.push({ kind: "text", text: markdown.slice(at) });
  return out;
}

function ranges(numbers: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < numbers.length; i++) {
    let j = i;
    while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++;
    out.push(i === j ? `${numbers[i]}` : `${numbers[i]}-${numbers[j]}`);
    i = j;
  }
  return out.join(", ");
}

// For a comment in the editor, which renders Markdown with highlighting per fence language but no
// per-line styling: the code in its language, and what the gutter said as a caption above it.
export function forComment(markdown: string): string {
  return segments(markdown).map((segment) => {
    if (segment.kind === "text") return segment.text;
    const { lang, rows } = segment.block;
    const numbered = (pick: (row: Row) => boolean) =>
      rows.filter((row) => !row.skip && row.number && pick(row)).map((row) => Number(row.number));
    const first = rows.find((row) => row.number)?.number;
    const last = [...rows].reverse().find((row) => row.number)?.number;
    const notes = [`lines ${first}-${last}`];
    const marked = numbered((row) => row.mark);
    const added = numbered((row) => row.sign === "+");
    if (marked.length) notes.push(`commented: **${ranges(marked)}**`);
    if (added.length) notes.push(`added: ${ranges(added)}`);
    const body = rows.map((row) => (row.skip ? "..." : row.text)).join("\n");
    const ticks = "`".repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `_${notes.join(" | ")}_\n\n${ticks}${lang || ""}\n${body}\n${ticks}`;
  }).join("");
}
