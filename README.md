# pi-btw

Ask read-only, context-aware side questions in [Pi](https://pi.dev/) without interrupting the main agent or polluting the main conversation history.

![The /btw overlay moves from the center to the top-right and bottom-right, then returns to the center at two larger sizes.](docs/side-chat.gif)

## Features

- Opens a floating overlay with scrollable Markdown history, streaming replies, and a multiline input box.
- Toggle focus between the side chat and Pi's main editor without closing the overlay (**F6** on macOS, **Alt+/** on Windows and Linux).
- Snapshots the current Pi session context by default, while keeping side messages completely isolated from the main conversation.
- Runs independently while the main agent is streaming or executing tools.
- Defaults to Pi's active model and uses Pi's authentication without declaring or executing tools.
- **Ctrl+P** cycles through available scoped models in session order (all available models if unscoped). **Shift+Tab** cycles the current model's supported reasoning levels. Both follow Pi's configured shortcuts and affect only the side chat's next request, leaving the draft and any active reply intact.
- Inside the overlay, `/history` opens saved project chats (Esc returns to the current chat). `/new` replaces the current chat with an ephemeral one using the current main context. Save first to keep an unsaved chat.
- Type `/` inside the focused side chat to see commands. Use ↑/↓ to navigate, Tab to complete, Enter to run a completed command, or Esc to dismiss suggestions. Inline `/inject` and `/summarize` queue the transcript or summary for the next main turn.
- Inside the side chat, enter `/model` to search available models, or `/save [name]` to persist the conversation. Use ↑/↓ and Enter to select, or Esc to cancel. Selecting **Use main agent's model** follows Pi's active model again.
- `/btw resume` keeps the selection. A new `/btw` or `/btw fresh` follows the main model again.
- Ephemeral by default — unsaved conversations stay in memory only for the current Pi session. Opt in per conversation with `/btw save` (or `/save` inside the overlay) to keep up to **3 saved conversations per project** and **10 globally** for **48 hours** of inactivity across sessions and restarts.

## Installation

Requires Pi 1.10.0 or newer.

```sh
pi install git:github.com/aksuharun/pi-btw
```

If Pi is already running, run `/reload` or restart Pi. Then type `/btw` (or `/side`) to open the side chat.

## Usage

`/side` is an alias for `/btw` and supports every subcommand and option below.

| Command | Behavior |
|---|---|
| `/btw` | Start a new ephemeral side conversation in an empty overlay. |
| `/btw <question>` | Start a new ephemeral side conversation, snapshot main context, and immediately submit `<question>`. |
| `/btw fresh` | Start an empty ephemeral side chat without the main conversation, project instructions, or working directory. |
| `/btw fresh <question>` | Start without inherited context and immediately submit `<question>`. |
| `/btw resume` | Restore the last in-memory chat, including its context mode, history, and draft. Refocuses an already open overlay, or opens an empty chat if none exists. |
| `/btw save` | Persist the current side conversation (auto-titled from the first question). Also works as `/save` inside the overlay. |
| `/btw save <name>` | Persist (or rename) the current side conversation with a custom title. Also works as `/save <name>` inside the overlay. |
| `/btw history` | Open the saved conversations picker for the current project (`↑/↓` navigate, `Enter` resume, `Del` delete, `Esc` cancel). |
| `/btw compact` | Use the side model to condense earlier exchanges for future side requests. Keeps the full transcript for scrolling, copying and injection. Inside the overlay, use `/compact`. |
| `/btw inject` | Queue all completed side exchanges as visible reference material for the next main prompt. |
| `/btw summarize` | Queue a concise side-model summary for the next main prompt. Reuses any existing compaction summary. |
| `/btw copy` | Copy the latest completed answer as Markdown. Inside the overlay, use `/copy`. |
| `/btw copy all` | Copy all completed question–answer pairs in order, without thinking or inherited context. Inside the overlay, use `/copy all`. |
| `/btw clear` | Clear the current side conversation (and delete it from disk if it was saved). |
| `/btw clear all` | Delete all saved side conversations for the current project and clear the active side chat. |

### Persistence & history

Side conversations are **ephemeral by default** and show `Ephemeral` in the overlay header. When you want to keep a conversation across main sessions (`/new`, `/resume`, `/fork`) or restarts, run `/btw save [name]` (or `/save [name]` inside the overlay):

- **Auto-persist once saved:** Subsequent completed exchanges, model selections, and reasoning changes automatically update the saved file and reset the 48-hour inactivity timer. The header switches to `Saved · Expires in …`.
- **Project & global limits:** Up to **3 saved conversations per project** (identified by Git root, falling back to the working directory) and **10 globally**. When a limit is reached, Pi prompts you to choose an existing saved conversation to replace rather than evicting silently.
- **48-hour expiration:** Saved conversations expire automatically after 48 hours of inactivity and are cleaned up on startup and side-chat access. Resuming a saved conversation resets its timer.
- **Context continuity:** Resuming a saved conversation restores its original main-context snapshot (or stays context-free for `/btw fresh`). Internal reasoning/thinking and incomplete or failed responses are never persisted.

### Overlay size

Run these commands in Pi's main prompt. Sizes also accept `s`, `m`, or `l`, for example `/btw size m`. By default, the overlay is horizontally centered and slightly above the midpoint.

| Command | Size |
|---|---|
| `/btw size` | Show the saved size |
| `/btw size small` | 60 columns × 50% height |
| `/btw size medium` | 70 columns × 60% height (default) |
| `/btw size large` | 100 columns × 80% height |
| `/btw size 90 75` | Custom width (50–500 columns) and height (30–100%) |
| `/btw size reset` | Restore medium |

### Overlay position

| Command | Position |
|---|---|
| `/btw position` | Show the saved position |
| `/btw position top-right` | Use a named position (Tab shows all 25) |
| `/btw position 50 25` | Center horizontally, a quarter of the way down |
| `/btw position reset` | Restore the default (50% horizontal, 35% vertical) |

Use `/btw pos` as shorthand for `/btw position`. Use the full name or its initials: `/btw pos tr` means `top-right`, and `/btw pos cr` means `center-right`.

| Vertical ↓ / Horizontal → | 0% | 25% | 50% | 75% | 100% |
|---|---|---|---|---|---|
| 0% | `top-left` (`tl`) | `top-center-left` (`tcl`) | `top` (`t`) | `top-center-right` (`tcr`) | `top-right` (`tr`) |
| 25% | `upper-far-left` (`ufl`) | `upper-left` (`ul`) | `upper-center` (`uc`) | `upper-right` (`ur`) | `upper-far-right` (`ufr`) |
| 50% | `left` (`l`) | `center-left` (`cl`) | `center` (`c`) | `center-right` (`cr`) | `right` (`r`) |
| 75% | `lower-far-left` (`lfl`) | `lower-left` (`ll`) | `lower-center` (`lc`) | `lower-right` (`lr`) | `lower-far-right` (`lfr`) |
| 100% | `bottom-left` (`bl`) | `bottom-center-left` (`bcl`) | `bottom` (`b`) | `bottom-center-right` (`bcr`) | `bottom-right` (`br`) |

Percentages range from 0 to 100 across the space available after accounting for the overlay's dimensions.

Size and position apply on the next open. Use `/btw resume` to keep your chat and draft. Pi saves these preferences independently in its agent directory, not the conversation.

### Overlay controls

| Key | Action |
|---|---|
| `Enter` | Send message |
| `Shift+Enter` / `Ctrl+J` | Insert newline |
| `F6` (macOS) / `Alt+/` (Windows, Linux) | Toggle focus between the side chat and the main Pi editor without closing the overlay |
| `PgUp` / `PgDn`, `Alt+↑/↓`, mouse wheel | Scroll message history (`↑/↓` also scrolls when the input is empty) |
| `Ctrl+Home` / `Ctrl+End` | Jump to top / bottom |
| `Ctrl+C` | Cancel active stream, clear draft text, or close when empty and idle |
| `Esc` | Close the overlay while preserving the side conversation |

## Scope & Behavior

- **Read-only:** Side requests never declare or invoke tools and cannot edit files or run commands.
- **Isolated:** Side exchanges stay out of the main session unless you explicitly use `/btw inject` or `/btw summarize`. Both share data with the main model and session history on the next prompt, without starting a run. Neither includes internal thinking or the original main snapshot.
- **Privacy:** By default, each request sends a snapshot (including project instructions, working directory, tool arguments and results) and recent side exchanges to the currently selected provider. `/btw fresh` skips the snapshot entirely, including on follow-ups. Switching models can send earlier data to a different provider. Direct model requests bypass main-agent context hooks, including redaction hooks. Saved conversations are written locally (`0600`) under Pi's agent directory (`pi-btw/history/`) without internal thinking blocks and expire after 48 hours of inactivity. Do not use this command if you rely on context redaction hooks to protect sensitive information.
- **Context limits:** The extension reserves reply space, drops older exchanges and shortens the snapshot as necessary. Oversized questions must be shortened.
- **Lifecycle:** Unsaved side conversations stay in memory only for the current Pi session; switching sessions (`/new`, `/resume`, `/fork`), reloading, or exiting clears them and cancels any in-flight side request. Explicitly saved conversations remain available through `/btw history` until deleted or expired.

## Development

With Node.js 22.20 or newer:

```sh
npm install
npm run typecheck
npm test
```

## License

Distributed under the [MIT License](LICENSE).
