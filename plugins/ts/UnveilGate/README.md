# UnveilGate

A LangBot plugin written in TypeScript. An agent asks before it acts. A person decides. A guard checks. Then the action runs one time.

## What it does

Most agent setups let the model call a tool as soon as it wants to. UnveilGate puts three checks between the agent and the tool, always in this order:

1. **Authority.** The tool must be on the list of tools that can be requested. The list is empty until you fill it, so a new install lets nothing through.
2. **Human approval.** The request becomes a ticket with a short code. An admin of the bot reads the ticket and sends `gate approve CODE` or `gate deny CODE` in the same chat. The agent has no way to send that command.
3. **Guard.** Just before the approved action runs, fixed rules check it again. The guard has no model in it, so the same request always gets the same answer.

After the three checks, the gate itself calls the tool, with the parameters the admin saw. The agent never calls the tool directly.

## The parts

| Part | Name | Who uses it |
| --- | --- | --- |
| Tool | `request_action` | The agent. Opens a ticket. Runs nothing. |
| Tool | `run_approved_action` | The agent. Runs an approved ticket one time. |
| Command | `gate list` | Anyone in the chat. Shows the tickets of this chat. |
| Command | `gate show CODE` | Admin. Shows the tool, the parameters and the agent's reason. |
| Command | `gate approve CODE` | Admin. |
| Command | `gate deny CODE` | Admin. |

## Rules the gate keeps

- A ticket belongs to the chat that asked for it. Another chat cannot see it, approve it or run it.
- LangBot decides who is an admin. The gate reads that value from LangBot, not from the message.
- A ticket runs one time. It is marked as used before the tool starts, so a crash in the middle does not let it run again.
- The tool runs with the stored parameters. Parameters sent with `run_approved_action` are ignored.
- A ticket that is not approved and run inside its lifetime expires. An approval expires too.
- Tickets are kept in LangBot's plugin storage. The plugin writes no files.
- A setting that is not usable stops the plugin. It does not fall back to a default.

## What the guard checks

- The tool is still on the list.
- The parameters are 16 KiB or less and are nested 16 levels or less.
- No key, value or tool name holds a character that a person cannot see in a chat message (zero-width characters, text direction marks, control characters other than tab and line breaks). With such a character, the text an admin approved can differ from the text that runs.
- No key, value, tool name, or the parameter text as a whole matches one of your guard patterns.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `allowed_tools` | empty | Exact names of the tools an agent may request. |
| `blocked_patterns` | empty | Regular expressions, not case sensitive, for the guard. |
| `ticket_ttl_minutes` | 15 | Lifetime of a request, and of an approval. 1 to 1440. |
| `max_pending_per_session` | 5 | Open requests one chat can have. 1 to 50. |

## Set it up so the gate is the only way

The gate controls the actions that go through it. It cannot stop a tool that the agent can call directly. So:

1. In the plugin page of LangBot, read and confirm the permissions the plugin asks for: `storage.plugin` (keeps the tickets), `plugin_tools` and `mcp` (runs the approved tool). LangBot keeps the plugin off until a member confirms them. The plugin does not ask for the `sandbox` permission, so it cannot run shell or code tools.
2. In the pipeline, give the agent the two gate tools.
3. Take the tools you want to protect away from the agent's own tool list.
4. Put those tool names in `allowed_tools`.
5. In the bot's command settings, add this plugin as a command processor. Without it LangBot does not pass the `gate` command to the plugin.

In a chat, put the bot's command prefix before the command. With the default prefix that is `/gate approve CODE`.

## Run it

You need Node.js 22 or later and a running LangBot.

```sh
npm install
npm run build
export DEBUG_RUNTIME_WS_URL=ws://localhost:5401/plugin/debug/ws   # LangBot shows this URL with the key
export PLUGIN_DEBUG_KEY=...   # LangBot shows this key in the plugin debug info
npm start
```

The plugin connects to the LangBot Plugin Runtime, registers, and connects again by itself if the connection drops.

## Tests

```sh
npm test            # all tests
npm run test:unit   # gate, guard, settings and manifest
npm run test:e2e    # against the real Plugin Runtime of this repository
```

The end-to-end test starts `lbp rt` from `sdk/` with `uv`, takes the place of LangBot on the control connection, and starts the built plugin as its own process. Each tool call, command, storage call and file transfer in that test crosses the real Runtime.

## What was tested, and what was not

- Tested against the real Plugin Runtime: each tool, the command, storage, the file transfer, a restart, and settings that cannot be used.
- Tested against a real LangBot started from this repository: the plugin registers, LangBot asks for the permission confirmation, the plugin turns on after it, saved settings arrive, and the plugin connects again after LangBot restarts it.
- Not tested against a real LangBot: a full chat with a live bot and a live agent. That needs a model provider and a message platform.

## Limits you should know

- LangBot installs and starts Python plugins only. This plugin is its own process and uses the Runtime's connection for external plugin processes, which LangBot names the debug connection. It cannot be packed as a `.lbpkg` or published to the Marketplace in this form.
- LangBot gives the debug key a limited lifetime. If the plugin has to connect again after the key changed, start it with the new key.
- The plugin host in `src/runtime/` runs Tool and Command components. It does not run the other component kinds.
- The guard is a set of fixed rules. It stops what the rules describe and nothing more. The person who approves is still the main check.
- This is research in progress.

## Layout

```
manifest.yaml            plugin manifest and settings
components/              tool and command manifests
src/runtime/             action protocol client and plugin host
src/gate/                settings, guard and ticket logic
src/plugin.ts            binds the gate to the tools and the command
src/main.ts              entry point
test/                    unit tests and the end-to-end test
```

UNVEIL Research Center LLC and Zero
