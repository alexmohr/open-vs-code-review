import * as vscode from "vscode";
import { VERDICT_THEME } from "./review";

// Tree rows of the user's threads carry a review-verdict: URI so their label takes the verdict's color.
export class Verdicts implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== "review-verdict") return undefined;
    const theme = VERDICT_THEME[uri.query];
    if (!theme) return undefined;
    const badge = { "not addressed": "!", partly: "~", addressed: "+", answered: "?" }[uri.query];
    return new vscode.FileDecoration(badge, uri.query, new vscode.ThemeColor(theme));
  }
}
