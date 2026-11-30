# doc-screenshots

Regenerates every screenshot in the Dialog IDE manual (`docs/modules/ROOT/images/`). Not part of the
published extension or npm package.

```
npm install              # once (just playwright-core; it drives the Chrome and VS Code you already have)
npm run build            # in the repo root, whenever the extension changed
node shoot.mjs --list
node shoot.mjs           # everything, ~5 minutes
node shoot.mjs --group webview|vscode|browser
node shoot.mjs command-palette status-bar-item
node shoot.mjs --out /tmp/preview skein-panel-annotated
```

Prerequisites, how it works, and troubleshooting are in
[`.claude/skills/regenerate-doc-screenshots/SKILL.md`](../../.claude/skills/regenerate-doc-screenshots/SKILL.md).
