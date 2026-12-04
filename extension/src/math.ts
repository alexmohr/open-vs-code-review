import * as vscode from "vscode";
import { mathjax } from "mathjax-full/js/mathjax.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { SVG } from "mathjax-full/js/output/svg.js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";

// Formulas become SVG images: VS Code's comments render Markdown with images but run no script
// and take no stylesheet, so KaTeX or MathJax in the page cannot work there. The same images go
// into the overview, so both look alike.
const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
const document = mathjax.document("", {
  InputJax: new TeX({ packages: AllPackages.filter((name: string) => name !== "bussproofs") }),
  // "local" defines each glyph once per formula and reuses it, a fraction of the size of "none".
  OutputJax: new SVG({ fontCache: "local" }),
});
const cache = new Map<string, string>();

// An image is not styled by its page, so the color goes into the SVG itself.
function color(): string {
  const kind = vscode.window.activeColorTheme.kind;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? "#1f2328" : "#d4d4d4";
}

// TeX to a Markdown image; the TeX itself is the alt text, so a failure still reads.
export function formula(tex: string, display: boolean): string {
  const key = `${display ? "D" : "I"}${color()}${tex}`;
  let image = cache.get(key);
  if (image === undefined) {
    try {
      const node = document.convert(tex, { display, em: 16, ex: 7, containerWidth: 1280 });
      let svg = adaptor.innerHTML(node).replace(/currentColor/g, color());
      // Sizes in ex follow the image's own font, which an <img> does not have.
      svg = svg.replace(/(width|height)="([\d.]+)ex"/g, (_m, side: string, value: string) => `${side}="${(Number(value) * 7).toFixed(1)}px"`);
      if (!svg.includes("xmlns=")) svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
      const alt = tex.replace(/[[\]\n]/g, " ").trim();
      image = `![${alt}](data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")})`;
    } catch {
      image = display ? `\n\`\`\`latex\n${tex}\n\`\`\`\n` : `\`${tex}\``;
    }
    cache.set(key, image);
  }
  return display ? `\n\n${image}\n\n` : image;
}

// $$...$$ and $...$ in text quoted from a standard. Inline math follows Pandoc's rule (no space
// inside the dollars, no digit after the closing one), so prices and shell variables stay text.
export function withFormulas(markdown: string): string {
  return markdown
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => formula(tex.trim(), true))
    .replace(/(^|[^\\$\w])\$(?=\S)([^$\n]+?)(?<=\S)\$(?!\d)/g, (_m, before: string, tex: string) => before + formula(tex, false));
}
