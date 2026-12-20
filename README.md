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
- Inside the side chat, enter `/model` to search available models. Use ↑/↓ and Enter to select, or Esc to cancel. This changes only the side chat. Select **Use main agent's model** to follow Pi's active model again.
- `/btw resume` keeps the selection. A new `/btw` or `/btw fresh` follows the main model again.
- Keeps one in-memory side conversation per Pi session that you can dismiss and reopen anytime.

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
| `/btw` | Clear the previous side conversation and open an empty overlay. |
| `/btw <question>` | Clear the previous side conversation, snapshot main context, and immediately submit `<question>`. |
| `/btw fresh` | Start an empty side chat without the main conversation, project instructions, or working directory. |
| `/btw fresh <question>` | Start without inherited context and immediately submit `<question>`. |
| `/btw resume` | Restore the previous chat, including its context mode, history, and draft. Refocuses an already open overlay, or defaults to `/btw` if none exists. |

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
- **Isolated:** Side questions and answers are never written to Pi's session history or main context window.
- **Privacy:** By default, each request sends a snapshot (including project instructions, working directory, tool arguments and results) and recent side exchanges to the currently selected provider. `/btw fresh` skips the snapshot entirely, including on follow-ups. Switching models can send earlier data to a different provider. Direct model requests bypass main-agent context hooks, including redaction hooks. Do not use this command if you rely on those hooks to protect sensitive information.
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
