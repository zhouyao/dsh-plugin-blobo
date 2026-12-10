# dsh-plugin-blobo

A zero-dependency [DeepSeek Harness](https://www.deepseek.com/harness) (DSH) plugin that mirrors the agent's session state onto the Blobo desktop pet through Blobo's local status bridge.

When the agent thinks, the pet walks. When it waits for your approval, the pet stops and asks. When the turn finishes, the pet celebrates. Nothing leaves your machine.

| DSH session state | What the pet does |
| --- | --- |
| thinking / working | walks |
| waiting | stops and shows "waiting for your confirmation" |
| done | stops, happy bubble for 3s |
| error | stops and shows an error bubble |
| idle | stops and clears the bubble |

## Requirements

- DeepSeek Harness (developer preview) with plugin support.
- Blobo running on the same machine. The bridge listens on `http://127.0.0.1:31820/event`.
- A pet deployed in the Blobo slot bound to the `dsh` source.

## Install

### From GitHub (recommended)

1. Open DeepSeek Harness.
2. Go to **Plugins → Add plugin**.
3. Paste `https://github.com/zhouyao/dsh-plugin-blobo` and click **Install**.
4. Restart DSH so the new plugin layer loads.

### From the command line

Run the DSH plugin CLI with the same GitHub address:

```bash
npx @deepseek-ai/dsh plugin --profile web add github:zhouyao/dsh-plugin-blobo#main
```

Replace `web` with the profile you actually run, then restart DSH.

### From the tarball shipped with Blobo (offline)

Blobo bundles the same plugin as `blobo-dsh.tgz`. In Blobo's model setup card, click **Open installer folder**, then in DSH's **Add plugin** dialog enter the absolute path of that `.tgz` file.

### From a local checkout

In **Add plugin**, enter the absolute path of this directory (the one containing `package.json`).

## Configuration

The plugin has two optional settings, both read from the entry's `config` in your DSH profile patch:

| Option | Default | Meaning |
| --- | --- | --- |
| `port` | `31820` | Blobo bridge port. The `BLOBO_PORT` environment variable is used when the option is absent. |
| `includeSubagents` | `false` | Report subagent sessions too. Off by default so the pet follows the main agent only. |

```yaml
- id: blobo-dsh
  name: blobo-dsh
  config:
    port: 31820
    includeSubagents: false
```

The reported `source` is always `dsh`, so the plugin needs no per-project setup.

## Event mapping

| DSH event | Reported state | Notes |
| --- | --- | --- |
| `turn/start` | `thinking` | new turn |
| `step/start`, `assistant/chunk`, `assistant/message` | `thinking` | only while no tool is open, at most once every 25s |
| `tool/call` | `working` | ask-user tools (`ask_user`, `exit_plan_mode`, …) report `waiting` instead |
| `tool/result` | `error` or `working` / `thinking` | `error` when `data.error` is set; otherwise back to `working` if tools are still open, else `thinking` |
| `approval/asked` | `waiting` | approval prompt |
| `approval/decided` | `working` / `thinking` | resumes after the approval |
| `turn/end` | `done` / `waiting` / `idle` / `error` | `completed` → `done`, `blocked` → `waiting`, `aborted` → `idle`, anything else → `error` |
| `session/disposed` | `idle` | session cleanup |

While a turn is active the plugin reposts the last state every 25 seconds, so Blobo's 120s `waiting` / 600s `walking` fallbacks never retire the pet in the middle of a long task.

## Verify

Check that the bridge is up and the `dsh` source is enabled:

```bash
curl -s "http://127.0.0.1:31820/event?state=working&source=dsh"
```

`{"ok":true,...}` means the bridge accepts events for this source. A `400` means `dsh` is not enabled in Blobo yet — enable the source and bind a pet to its slot first.

Then run any task in DSH that uses a tool: the pet starts walking, stops on an approval prompt, and celebrates when the turn ends.

## Troubleshooting

- **The pet never reacts.** Confirm Blobo is running, the slot is bound to `dsh`, and the bridge replies `{"ok":true}` to the curl above. Then confirm the plugin is enabled under DSH → Plugins and that DSH was restarted after installing.
- **The plugin is installed but DSH ignores it.** Restart DSH again. Changes to the plugin layer are only applied on startup.
- **Events stop after a restart.** Restart Blobo first, then DSH, so the plugin's first events reach a live bridge.
- **The pet walks but never stops.** A turn that never emits `turn/end` (for example a crashed session) relies on Blobo's 600s walking timeout.

## Safety

- The plugin only talks to `127.0.0.1:31820`; it never contacts a remote host.
- Requests are fire-and-forget with a 350ms timeout. Failures are swallowed, so a closed Blobo can never block or slow down DSH.
- Only three fields are sent: `state`, `source` (`dsh`), and `project` (a short folder name used for logging).

## Files

| File | Purpose |
| --- | --- |
| `package.json` | package manifest; declares the `dsh.bundle.patch` entry |
| `cordis.patch.yml` | registers the plugin inside the DSH plugin layer |
| `index.js` | the plugin itself (ESM, no dependencies) |

## Development

There is no build step. Validate the entry file with:

```bash
node --check index.js
```

To produce the tarball that Blobo ships:

```bash
npm pack
```
