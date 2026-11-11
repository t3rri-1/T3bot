# T3bot

A WhatsApp bot built on [Baileys](https://github.com/WhiskeySockets/Baileys) v7 (Node.js, ES modules). It ships with 250+ commands, runs happily on small free hosts, and can update itself from this repository.


## Requirements

| | |
|---|---|
| Node.js | 20 or newer (the Baileys fork needs it) |
| Package manager | yarn 1.22 (`packageManager` in `package.json`) or npm |
| ffmpeg | bundled through `@ffmpeg-installer/ffmpeg`, or point `FFMPEG_PATH` at your own |
| git | only needed for self-updating (see [Updating](#updating)) |

## Quick start

```bash
git clone https://github.com/t3rri-1/T3bot
cd T3bot
yarn install --production      # or: npm install --omit=dev
# create a .env file next to package.json with your settings, see Configuration
npm start
```

**First login.** Put your WhatsApp number (country code, no `+`) in `SUDO`.

### Getting a session ID

If you don't have a `SESSION_ID` yet, generate one at https://t3rri-id.onrender.com and paste it into `.env` as `SESSION_ID`. With it set, the bot restores that session instead of asking for a pairing code.

- With a `SESSION_ID`, the bot restores that session.
- With no `SESSION_ID`, the bot asks WhatsApp for a pairing code for the `SUDO` number and prints it in the console. On the phone: **WhatsApp → Linked devices → Link a device → Link with phone number instead**, then enter the code. A new code is issued about every 3 minutes, a few times, before the bot waits for the next restart.


## Configuration

Set these as environment variables or in a `.env` file. Everything is optional except that you need a `SUDO` number or a `SESSION_ID` to log in.

| Variable | What it does |
|---|---|
| `SESSION_ID` | Session to restore. Leave empty to link with a pairing code instead. |
| `SUDO` | Owner number(s) with country code. Several numbers: separate with `;`. Also the number a pairing code is requested for. |
| `BOT_INFO` | `Owner;Bot name;Logo URL`, used in menus and cards. |
| `STICKER_PACK` | `Author;Pack name` written into stickers. |
| `WARN_COUNT` | Warnings before the bot acts on a user (default `3`). |
| `TIME_ZONE` | Time zone for schedules and timestamps. |
| `CHANNEL_JID` | Default WhatsApp channel for `.upch` (you can also give a channel in the command). |
| `API_ID` | Base URL of the API used by some commands. |
| `DATABASE_URL` | PostgreSQL URL. Leave unset to use SQLite (`./database.db`). |
| `PORT` | Port of the keep-alive HTTP page (default `8000`). |
| `FGSI_API_KEY` | Key for the fgsi.dpdns.org tools (`hdvid`, `img2img`). A shared one is built in, set your own if it stops working. |
| `ANTITAG_LIMIT` | Members tagged in one message from which `antitag` acts (default `5`). |
| `DEBUG` | Extra logging while developing. |


## Terri, the AI

Terri is the only AI of the bot (the old AI commands, `.gpt`, `.gemini`, `.claude`, `.flux` and the rest, are gone). She chats,
and she can run **any command of the bot** for whoever asks. She answers whenever she is called, nothing has to be switched on
first: start a message with her name (no prefix, even when the bot has one, also when you type it from the bot's own number),
tag the bot, or reply to one of her answers.

| Say | What happens |
|---|---|
| `Terri how are you` | She answers, like Meta AI: text, code blocks and tables in one rich message. |
| `Terri menu`, `Terri play gata` | She runs that command at once, without asking the AI. |
| `this song called gata` | No command word: she reads the list of commands, finds the one that sends a song and runs it. |
| `Terri ping then the menu` | Several commands, one after the other. |
| `Terri block this one` | Same as `.block` (reply to the person, or mention them). |
| `Terri send me buttons for the menu and the repo` | She can answer with buttons, rich messages and A2UI cards. |
| `Terri do it again` / `what were you doing?` | She remembers, see below. |

**Every command, with your own permissions.** Whatever Terri runs goes through the same checks as a typed command (private mode,
bans, disabled commands, groups only, owners only), so someone who is not an owner is told it is for owners only. The owner can
have her run anything, `restart` and `setvar` included. The only commands she never runs by herself are `eval`, `exec` and
`install`, which run code that she would have to write: those have to be typed. A command named in words (`Terri play gata`) runs
at once; commands that change something (owner or group commands) only run that way when nothing but a target follows
(`Terri block this one`), never on a whole sentence (`Terri leave me alone` is a sentence).

**She finds commands by reading.** The AI is given the whole list of the bot's commands with their descriptions, so a new plugin
is known to her at once, with its own `desc`. `INTENTS` at the top of `bot/terri.js` only adds hints where several commands fit
(a song: `play` sends the file, `song` is the player with lyrics, `yts` shows results). When a command fails (it crashes, or only
says "no results") she is shown why and tries another command that does the same job, once.

**She remembers, like Meta AI.** The conversation, what she did (the commands she ran and what they sent) and what people tell her
about themselves (their name, what they like) are kept in the database (table `terri_memory`, created by itself), so they survive
a restart. Facts follow the person from chat to chat, conversations stay where they happened. `.terri memory` shows what she
knows about you, `.terri forget` makes her forget you and this conversation, `.terri reset` makes her forget everybody; people
can also just say "Terri forget that". Conversations older than a day are not brought up again, what she did is kept for a week.

**Chatbot mode.** `.terri on` (owners only) makes her also answer without being called: every message in private chats
(`.terri dm on|off`) and replies to the bot's messages in groups (`.terri gc on|off`). Off, she stays quiet unless she is called.

**Who answers (T3ai).** DeepSeek through NoteGPT first, DeepAI when that does not answer, and the old T3ai API as the last one
(`deepSeekThinking`, `chatDeepAI` and `askApi` in `bot/terri.js`). An engine that fails twice in a row is left alone for 90
seconds, so a dead one does not slow every answer down.

## Deploying

| Where | How |
|---|---|
| **Docker** | `docker build -t t3bot .` then run it with your env vars. The image clones this repo from GitHub (not your local folder), so self-updating works out of the box. |
| **Render** | Use `render.yaml` (a Docker web service). Fill in `SUDO` and, if you have one, `SESSION_ID`. |
| **Heroku** | `app.json` and `heroku.yml` describe a container deploy. |
| **Panel hosts (zip upload)** | Upload the project, install dependencies, start with `npm start`. No `.git` folder is needed, the first update check creates one (see below). |

## License

MIT. See [LICENSE](LICENSE).
