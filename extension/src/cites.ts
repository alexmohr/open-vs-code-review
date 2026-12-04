import { withFormulas } from "./math";

export interface Cite { label: string; path: string; lines: string }
export interface Quote { label: string; source: string; text: string; cite?: Cite }

// build_review.py --context writes, after the links and the code, one block per cited clause:
// a bold label with the file and lines in backticks, then the clause verbatim as a quote.
const LABEL = /^\*\*(.+?)\*\* \(`([^`]+)`\)$/;

export function splitContext(context: string, cites: Cite[] = []): { code: string; quotes: Quote[] } {
  const code: string[] = [];
  const quotes: Quote[] = [];
  for (const line of context.split("\n")) {
    // The block's own markers are not part of the code or of the last quote.
    if (/^<!-- \/?context -->$/.test(line.trim())) continue;
    const label = LABEL.exec(line);
    if (label) {
      quotes.push({ label: label[1], source: label[2], text: "", cite: cites.find((cite) => cite.label === label[1]) });
    } else if (quotes.length) {
      quotes[quotes.length - 1].text += line.replace(/^> ?/, "") + "\n";
    } else {
      code.push(line);
    }
  }
  return { code: code.join("\n").trim(), quotes: quotes.map((quote) => ({ ...quote, text: quote.text.trim() })) };
}

function command(name: string, args: unknown[]): string {
  return `command:${name}?${encodeURIComponent(JSON.stringify(args))}`;
}

function escape(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

// The source opens the standard's Markdown at the clause; without its cite line it stays text.
export function sourceLink(quote: Quote): string {
  if (!quote.cite) return `<code>${escape(quote.source)}</code>`;
  return `<a href="${command("review.openStandard", [quote.cite.path, quote.cite.lines])}"><code>${escape(quote.source)}</code></a>`;
}

// VS Code cuts a comment's Markdown at 100,000 characters, which can fall inside a <details>
// and leave it unopenable. Formulas are the bulk, so past the budget they stay TeX.
const BUDGET = 60000;

// Each clause collapsed under its label, its formulas rendered, as Markdown with HTML that both a
// comment in the editor and the overview's renderer accept.
export function quotesMarkdown(quotes: Quote[], budget = BUDGET): string {
  const render = (images: boolean) => quotes.map((quote) => {
    const text = images ? withFormulas(quote.text) : quote.text;
    const body = text.split("\n").map((line) => `> ${line}`).join("\n");
    return `<details><summary><b>${escape(quote.label)}</b> &middot; ${sourceLink(quote)}</summary>\n\n${body}\n\n</details>`;
  }).join("\n\n");
  const out = render(true);
  return out.length <= budget ? out : render(false);
}
