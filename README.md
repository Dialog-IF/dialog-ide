# Dialog IDE

Dialog IDE is a VS Code extension for developing interactive fiction in the [Dialog](https://github.com/dialog-if/dialog) programming language. Its centerpiece is the **Skein**: an interactive, web-style panel for running, testing, and debugging your project without leaving the editor.

The Skein wraps Dialog's own debugger (`dgdebug`) and *remembers* every command and response you try, in an ever-growing tree. You can time travel back to any earlier point and branch off, bless responses as correct, replay every path through your project in seconds to catch regressions, and trace exactly which predicates fired for a command.

Dialog IDE also provides `.dg` syntax highlighting, an Outline view, workspace-wide symbol search, project scaffolding, export to story files (`zblorb`, `z8`, `aa`) and a web page with an in-browser player, and a headless command-line tool (`dgbuild`) for scripts and CI.

## Documentation

The full manual is published as part of the Dialog web site:

**[Dialog IDE manual](https://dialog-if.github.io/manual/dialog-ide/main/index.html)**

It covers installation, project setup (`dialog.json`), using the Skein, tracing and dynamic state, building and exporting, the `dgbuild` command-line interface, keyboard shortcuts, and troubleshooting.

## Installing

Search for **Dialog IDE for VS Code** in the VS Code Extensions view and install it, or install from the command line:

```bash
code --install-extension dialog-if.dialog-vsc
```

The Dialog toolchain is bundled for Windows, Apple Silicon Macs, and Linux (x64). See the manual for requirements on other platforms.

## Feedback

Get involved at the [Interactive Fiction Community Forum](https://intfiction.org/t/dialog-ide-0-0-1/81465/7) to provide feedback and ideas.

## Contributing to the manual

The manual's [Antora](https://antora.org) source lives in this repository under [`docs/`](docs/README.md).

## License

[Apache License 2.0](LICENSE). The vendored `.dg` TextMate grammar and language configuration are separately MIT-licensed - see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
