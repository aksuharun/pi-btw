# pi-btw

Ask read-only, context-aware side questions in [Pi](https://pi.dev/) without interrupting the main agent or polluting the main conversation history.

![Pi’s /btw side chat using Gemini Neon over a main conversation with GPT-6 Luna](docs/side-chat.png)

## Features

- Opens a floating overlay with scrollable Markdown history, streaming replies, and a multiline input box.
- Snapshots the current Pi session context when starting a new side chat, while keeping side messages completely isolated from the main conversation.
- Runs independently while the main agent is streaming or executing tools.
- Defaults to Pi's active model and uses Pi's authentication without declaring or executing tools.
- **Ctrl+P** cycles through available scoped models in session order (all available models if unscoped). **Shift+Tab** cycles the current model's supported reasoning levels. Both follow Pi's configured shortcuts and affect only the side chat's next request, leaving the draft and any active reply intact.
- Inside the side chat, enter `/model` to search available models. Use ↑/↓ and Enter to select, or Esc to cancel. This changes only the side chat. Select **Use main agent's model** to follow Pi's active model again.
- `/btw resume` keeps the selection. A fresh `/btw` follows the main model again.
- Keeps one in-memory side conversation per Pi session that you can dismiss and reopen anytime.

## Installation

Requires Pi 1.10.0 or newer.

Try locally without installing:

```sh
pi -e ./pi-btw
```

Or install from a local path or Git repository:

```sh
pi install /path/to/pi-btw
```

Restart Pi or run `/reload`. No `npm install` is required to use the extension in Pi.

## Usage

| Command | Behavior |
|---|---|
| `/btw` | Clear the previous side conversation and open an empty overlay. |
| `/btw <question>` | Clear the previous side conversation, snapshot main context, and immediately submit `<question>`. |
| `/btw resume` | Reopen the previous side conversation with its history and unsent draft intact (or start fresh if none exists). |

### Overlay controls

| Key | Action |
|---|---|
| `Enter` | Send message |
| `Shift+Enter` / `Ctrl+J` | Insert newline |
| `PgUp` / `PgDn`, `Alt+↑/↓`, mouse wheel | Scroll message history (`↑/↓` also scrolls when the input is empty) |
| `Ctrl+Home` / `Ctrl+End` | Jump to top / bottom |
| `Ctrl+C` | Cancel active stream, clear draft text, or close when empty and idle |
| `Esc` | Close the overlay while preserving the side conversation |

## Scope & Behavior

- **Read-only:** Side requests never declare or invoke tools and cannot edit files or run commands.
- **Isolated:** Side questions and answers are never written to Pi's session history or main context window.
- **Privacy:** Each request sends a snapshot (including project instructions, working directory, tool arguments and results) and recent side exchanges to the currently selected provider. Switching models can send earlier data to a different provider. Direct model requests bypass main-agent context hooks, including redaction hooks. Do not use this command if you rely on those hooks to protect sensitive information.
- **Context limits:** The extension reserves reply space, drops older exchanges and shortens the snapshot as necessary. Oversized questions must be shortened.
- **Session-scoped:** One side conversation is kept in memory per Pi session; switching sessions (`/new`, `/resume`, `/fork`), reloading, or exiting clears it and cancels any in-flight side request.

## Development

With Node.js 22.20 or newer:

```sh
npm install
npm run typecheck
npm test
```

## License

Distributed under the [MIT License](LICENSE).
