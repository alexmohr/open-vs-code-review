// Copies the review skill's scripts into the extension, so it runs without the skill installed,
// and the repository's license next to them for the package. skills/review/scripts stays the
// only source of the scripts.
const fs = require("fs");
const path = require("path");

const from = path.join(__dirname, "..", "..", "skills", "review", "scripts");
const to = path.join(__dirname, "..", "python");
fs.rmSync(to, { recursive: true, force: true });
fs.mkdirSync(to, { recursive: true });
for (const name of fs.readdirSync(from).filter((n) => n.endsWith(".py"))) {
  fs.copyFileSync(path.join(from, name), path.join(to, name));
}
fs.copyFileSync(path.join(__dirname, "..", "..", "LICENSE"), path.join(__dirname, "..", "LICENSE"));
