import * as vscode from "vscode";
import { Review } from "./review";
import { Node, Tree } from "./tree";

// Keeps the sidebar on the file and hunk at the cursor.
export function follow(view: vscode.TreeView<Node>, tree: Tree, review: () => Review | undefined): vscode.Disposable & { schedule(): void } {
  let timer: NodeJS.Timeout | undefined;
  // The row of the cursor's last known place, also when it was not revealed.
  let last: string | undefined;
  let revealing: string | undefined;
  let heldUntil = 0;

  async function update(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    // Revealing in a hidden view would open the sidebar.
    if (!editor || !view.visible) return;
    const at = review()?.placeAt(editor.document.uri, editor.selection.active.line + 1);
    if (!at) return;
    const node: Node = at.hunk ? { kind: "hunk", path: at.path, ...at.hunk } : { kind: "file", path: at.path };
    const id = tree.rowId(node);
    if (id === last) return;
    last = id;
    // Leave a selection of several rows alone: it is waiting for a context menu command.
    if (Date.now() < heldUntil || view.selection.length > 1) return;
    revealing = id;
    try {
      await view.reveal(node, { select: true, focus: false });
    } catch {
      // The tree was refreshed meanwhile; the next move of the cursor tries again.
      if (last === id) last = undefined;
    }
  }

  function schedule(): void {
    clearTimeout(timer);
    timer = setTimeout(() => void update(), 150);
  }

  const subscriptions = [
    vscode.window.onDidChangeActiveTextEditor(schedule),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor !== vscode.window.activeTextEditor) return;
      if (event.kind === vscode.TextEditorSelectionChangeKind.Mouse || event.kind === vscode.TextEditorSelectionChangeKind.Keyboard) heldUntil = 0;
      schedule();
    }),
    view.onDidChangeVisibility(schedule),
    // A clicked row, such as a draft, stays selected while its editor opens instead of giving way
    // to the hunk it is on. "Continue reviewing" is only a button.
    view.onDidChangeSelection(({ selection }) => {
      const node = selection[0];
      if (node && node.kind !== "continue" && (!revealing || tree.rowId(node) !== revealing)) heldUntil = Date.now() + 1500;
      revealing = undefined;
    }),
  ];
  return {
    schedule,
    dispose: () => {
      clearTimeout(timer);
      for (const item of subscriptions) item.dispose();
    },
  };
}
