# Lattice 0.50 — installation guide for coding assistants

Claude Code, Codex CLI, Cursor, Antigravity, Pi and other assistants should follow Steps 0–6 in order. For interactive use, see the [README](../README.md), [subagents](subagents.md) and [multi-agent guide](multi-agents.md).

Inspect first. Preserve existing files and services. Never delete user state to bypass an installer guard, copy personal Pi credentials, cookies or SSH keys, or print secrets. Keep services on loopback.

## Step 0 — Inspect the target without writing

Run in Bash on Linux or macOS. Check the proposed clone location and any existing `.runtime/dashboard-source` and `.runtime/host` before installing.

```bash
uname -srm
command -v git python3 node npm pnpm curl agy || true
node -v
npm -v
command -v pnpm >/dev/null && pnpm -v
dir="${PI_RESEARCH_AGENT_DIR:-$HOME/.local/share/pi-research-harness/agent}"
printf 'Agent directory: %s\n' "$dir"
if [ -e "$dir" ] || [ -L "$dir" ]; then ls -ld "$dir"; ls -A "$dir"; fi
if command -v ss >/dev/null; then ss -lnt
elif command -v netstat >/dev/null; then netstat -an
else echo "Port availability unknown"; fi
```

Require Git, Python 3, Node.js ≥22.19 and npm. Dashboard also needs pnpm 11.15.1 and uses curl for the HTTP check. Check ports 8000 (Dashboard), 18767 (Workbench Sync) and 18768 (standalone host). For CLIProxyAPI, confirm the intended service already listens on 127.0.0.1:8317. Resolve missing prerequisites and conflicts before installation.

## Step 1 — Confirm the deployment in one message

Ask for the missing decisions together. Recheck any changed paths before writing.

1. Which absolute checkout path and `PI_RESEARCH_AGENT_DIR` should I use? The agent directory defaults to `$HOME/.local/share/pi-research-harness/agent`. A fresh install needs an absent or empty directory outside the checkout.
2. Do you want Dashboard plus CLI (default) or standalone CLI and host (`--host-only`)? Which optional flags apply (`--with-browser`, `--with-bundled-skills`, `--enable-image-generation`)?
3. How should I connect and assign models?
   - Choose local CLIProxyAPI, API keys via `models.json`, or Pi `/login`. For each endpoint, confirm the base URL, API format and **environment variable name** holding its key. For CLIProxyAPI, confirm whether to use `--set-default`. Never ask for key values in chat or files.
   - Give the exact `<provider>/<model-id>` for **Main / Intelligence**, **Commander / Reviewer** (ideally a second family), **Fast Worker / Bystander Router** (list both if different), and **Mainline Supervisor** (`PI_RESEARCH_SUPERVISOR_MODEL`, only if enabling supervision). Confirm the router endpoint approved to receive prompts. For `/login`, verify the IDs with `/model` after login.
4. Should I start services now or return launch commands? Do you want a synthetic demo project, and if so, where?

## Step 2 — Clone, preview and install

Substitute the confirmed absolute paths. Skip the clone for an existing checkout. Use the same approved flags for both installer runs. Stop on any failure.

```bash
export PI_RESEARCH_AGENT_DIR="<AGENT_DIR>"
git clone --branch main https://github.com/northkd/lattice.git "<REPO_DIR>"
cd "<REPO_DIR>"
flags=()  # For example, flags=(--host-only --with-bundled-skills)
bash scripts/install.sh --dry-run "${flags[@]}"
```

Review the paths and packages before proceeding in the same shell. The installer creates an isolated Pi runtime, agent settings, roles and standalone host configuration. Dashboard needs a fresh destination.

```bash
bash scripts/install.sh "${flags[@]}"
node scripts/install-packages.mjs "$PI_RESEARCH_AGENT_DIR" --check-only
node scripts/apply-subagents-v020.mjs "$PI_RESEARCH_AGENT_DIR" --check-only
if [[ " ${flags[*]} " != *" --host-only "* ]]; then
  node scripts/apply-dashboard-v020.mjs "${PI_RESEARCH_DASHBOARD_SOURCE:-$PWD/.runtime/dashboard-source}" --verify
fi
```

Run the offline checks on the stock checkout **before editing the policy**. Some tests assert the exact shipped router models and channels.

```bash
python3 scripts/check-release.py
node scripts/run-tests.mjs
```

## Step 3 — Configure and verify all four model settings

| Setting | Where to configure it | What to set |
| --- | --- | --- |
| 1. Default session model | `$PI_RESEARCH_AGENT_DIR/settings.json` | `defaultProvider` and `defaultModel` select the main interactive chat model. |
| 2. Provider registry and credentials | `$PI_RESEARCH_AGENT_DIR/models.json` or Pi `/login` | Register exact model IDs and endpoint details with environment references, or authenticate a built-in provider. |
| 3. Multi-agent and subagent policy | `extensions/research-loop/model-policy.json` | Map `provider`, `router`, `tiers` and every entry in `roles` for this checkout. |
| 4. Mainline supervision | `PI_RESEARCH_SUPERVISOR_MODEL` in the launch environment | Pin the exact authenticated supervisor if supervision is enabled. |

Use one registry path below, then complete the shared steps. A full ID joins the provider key and the exact model ID with `/`. Split **only at the first slash**. For `openrouter/openai/gpt-4.1-mini` the provider is `openrouter` and the model ID is `openai/gpt-4.1-mini`.

### Register models and credentials

Have the user export credentials privately in the launch environment. Keep the literal environment references shown below in JSON. Use a quoted heredoc delimiter (`<<'EOF'`) if writing from Bash. Never expand keys into a file, command line or log. Create `models.json` with mode `0600`, merging approved entries if it exists. The installer copies `models.example.json` as a reference only. Replace sample IDs with models available to this account.

Before the first Pi launch, point the Bystander Router at the isolated registry. Do this even for login-only setups to avoid reading personal Pi settings.

```bash
export PI_MODELS_JSON="$PI_RESEARCH_AGENT_DIR/models.json"
```

#### A. Local CLIProxyAPI

With `PI_RESEARCH_PROXY_API_KEY` already exported, sync the loopback `/v1/models` catalog. This replaces `providers.cliproxy` and preserves other providers. Omit `--set-default` unless approved.

```bash
node scripts/sync-cliproxy.mjs "$PI_RESEARCH_AGENT_DIR" --set-default
```

`--set-default` retains a listed default model or picks the first sorted ID. Verify the main choice below. A minimal manual equivalent for a proxy serving two IDs looks like this.

```json
{
  "providers": {
    "cliproxy": {
      "baseUrl": "http://127.0.0.1:8317/v1",
      "api": "openai-completions",
      "apiKey": "$PI_RESEARCH_PROXY_API_KEY",
      "models": [{"id": "gpt-4.1"}, {"id": "qwen3-8b"}]
    }
  }
}
```

#### B. Direct API keys or compatible endpoints

For direct OpenAI, DeepSeek or OpenRouter access, keep only the providers the user selected. For an OpenAI-compatible server such as vLLM, use its own provider key, approved `baseUrl`, key reference and served ID with `openai-completions`.

```json
{
  "providers": {
    "openai": {
      "baseUrl": "https://api.openai.com/v1",
      "api": "openai-completions",
      "apiKey": "${OPENAI_API_KEY}",
      "models": [{"id": "gpt-4.1"}, {"id": "gpt-4.1-mini"}]
    },
    "deepseek": {
      "baseUrl": "https://api.deepseek.com/v1",
      "api": "openai-completions",
      "apiKey": "${DEEPSEEK_API_KEY}",
      "models": [{"id": "deepseek-chat"}]
    },
    "openrouter": {
      "baseUrl": "https://openrouter.ai/api/v1",
      "api": "openai-completions",
      "apiKey": "${OPENROUTER_API_KEY}",
      "models": [{"id": "openai/gpt-4.1-mini"}]
    }
  }
}
```

For cross-family review, this alternative puts OpenAI, Anthropic and DeepSeek in one `models.json`. Use `anthropic-messages` for Anthropic-compatible endpoints.

```json
{
  "providers": {
    "openai": {
      "baseUrl": "https://api.openai.com/v1",
      "api": "openai-completions",
      "apiKey": "${OPENAI_API_KEY}",
      "models": [{"id": "gpt-4.1"}]
    },
    "anthropic": {
      "baseUrl": "https://api.anthropic.com",
      "api": "anthropic-messages",
      "apiKey": "${ANTHROPIC_API_KEY}",
      "models": [{"id": "claude-sonnet-4-5"}]
    },
    "deepseek": {
      "baseUrl": "https://api.deepseek.com/v1",
      "api": "openai-completions",
      "apiKey": "${DEEPSEEK_API_KEY}",
      "models": [{"id": "deepseek-chat"}]
    }
  }
}
```

#### C. Pi built-in provider

Run `./bin/pi-research` with the isolated directory exported. Have the user complete `/login` privately and choose the main model with `/model`. Record each confirmed full ID for the check below, then exit Pi before changing the policy. A built-in-only setup needs no `models.json`. If login is pending, report the unverified models and resume after confirmation.

### Set the main interactive model

For **both A and B**, merge these two top-level fields into the generated `$PI_RESEARCH_AGENT_DIR/settings.json`. Preserve packages, extensions, bridges and subagent preferences. For C, verify the selection from `/model`. This example selects `openai/gpt-4.1`. For A use `"defaultProvider": "cliproxy"` and the proxy's exact bare model ID.

```json
{
  "defaultProvider": "openai",
  "defaultModel": "gpt-4.1"
}
```

### Map the dispatch policy

Edit [model-policy.json](../extensions/research-loop/model-policy.json) in the deployed checkout. It is shared by sessions using that checkout. **Changing only `tiers` leaves the router and named roles pointing at the author's models.** Without CLIProxyAPI, rewrite all four sections and remove every `cliproxy/` reference. With CLIProxyAPI, still replace any unavailable IDs.

1. Set top-level `provider` to the primary provider key, e.g. `openai`. Use full IDs throughout the policy, including secondary providers.
2. Set `router.models` in preference order and rebuild `router.channels` with exactly those IDs as keys. The **Bystander Router** makes real-time routing decisions. Choose a fast, low-cost model such as `deepseek/deepseek-chat`, `openai/gpt-4.1-mini` or `cliproxy/qwen3-8b`. Only `official`, `oc` and `sqface` are recognized channel labels. Merge this example into the existing `router` object, preserving its schema and other controls.

   ```json
   {
     "models": ["deepseek/deepseek-chat"],
     "channels": {"deepseek/deepseek-chat": "official"}
   }
   ```

3. Update each tier's `models`, any `fallbackChain` arrays and `heavy.fallback`. Remove unavailable fallbacks and update stale notes. Keep `tiers.literature.external` and `roles.*.externalTool` separate from Pi model IDs.
4. Set **every** `roles.<name>.model` to a full ID in its assigned tier, for example `"model": "anthropic/claude-sonnet-4-5"` for `research-critic`. Preserve `tier`, `fixed` and `mustBeDistinct`. Use the following mapping for the multi-provider example.

| Tier | Purpose and example | Roles with explicit `model` fields |
| --- | --- | --- |
| `intelligence` | Frontier reasoning with `openai/gpt-4.1` | `research-theory`, `research-strategist`, `research-reframer`, `research-explorer`, `research-model-assessor`, `agy-advisor` |
| `commander` | Planning, supervision and adversarial review with `anthropic/claude-sonnet-4-5` | `research-critic`, `research-mainline-supervisor` |
| `worker` | Fast, concurrent execution with `deepseek/deepseek-chat` | The worker roles below use the `light` alias. |
| `heavy` | Mirror `intelligence` plus `commander` and choose a registered fallback. | Legacy alias |
| `light` | Mirror `worker` including its fallback chain. | `research-literature`, `research-numerics`, `research-ssh`, `research-web-oracle`, `research-agy`, `research-agy-sci` |
| `vision` | Use supported visual models in `models` and image generators in `imageModels`. Clear unused lists with `[]`. | Visual tasks |

**Router connection.** The [0.50 router](../extensions/research-loop/src/dispatch-router.mjs) reads `providers.cliproxy` from `PI_MODELS_JSON`. The launch variables `CLIPROXY_BASE_URL` and `CLIPROXY_API_KEY` take precedence. Check for unintended overrides. For other providers, supply both variables privately for an approved OpenAI-compatible gateway.

The router appends `/chat/completions`, strips only `cliproxy/` and sends other IDs intact. The gateway must accept, for example, `deepseek/deepseek-chat` or translate it to the served ID. Clear unsupported `router.thinking` and `router.reasoningEffort` values with `null`. Pi `/login` alone cannot authenticate this request. Without a working endpoint the shipped `failOpen` uses `fallback-rule`. Report that as rule-based routing.

**Independent review.** Follow `constraints.independenceCheck` and `roles.*.mustBeDistinct`. Use at least two families, e.g. GPT and Claude, for `research-theory` and `research-critic`. For a separate `evidence-auditor` call, pass an explicit top-level `model` from a family different from the author. A jury must differ from both derivations. Different providers or versions can serve the same family. Check observed identities after dispatch. If only one family is available, tell the user that same-family reviews are recorded as **correlated** and cannot count as independent.

### Pin the optional mainline supervisor

For [mainline supervision](../docs/SUPERVISION.md), set `export PI_RESEARCH_SUPERVISOR_MODEL="<provider>/<model-id>"` before starting Pi or its parent service. Match the base ID in `roles.research-mainline-supervisor.model` and include it in `commander`. A supported thinking suffix such as `:high` goes on the environment value.

```bash
export PI_RESEARCH_SUPERVISOR_MODEL="anthropic/claude-sonnet-4-5:high"
```

`extensions/mainline-supervision/` pins the exact launch value, including the suffix. Missing, invalid or mismatched values cause configuration to be refused without fallback. Inspect `/mainline-supervision status` first. Preserve existing scope and history. New projects require explicit user consent for the model and evidence scope. Never trigger a paid `check` to verify installation.

### Run the read-only model check

Run from the checkout root in the launch environment. For `/login` only, or a mixed setup, first set `export CONFIRMED_LOGIN_MODELS="openai/gpt-4.1 anthropic/claude-sonnet-4-5"` with **only** the exact built-in IDs confirmed in Pi. Otherwise unset it. This list is local to the check and grants no access.

```bash
node -e '
const fs = require("node:fs");
const env = process.env, dir = env.PI_RESEARCH_AGENT_DIR;
if (!dir || !require("node:path").isAbsolute(dir)) throw Error("Export an absolute PI_RESEARCH_AGENT_DIR first");
function read(file, optional = false) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) {
    if (optional && e.code === "ENOENT") return null;
    throw Error("Unreadable or invalid JSON: " + file);
  }
}
const p = read("extensions/research-loop/model-policy.json");
const s = read(dir + "/settings.json"), registry = read(dir + "/models.json", true);
const known = new Set((env.CONFIRMED_LOGIN_MODELS || "").split(/\s+/).filter(Boolean));
for (const [name, provider] of Object.entries(registry?.providers || {})) {
  for (const {id} of provider.models || []) if (typeof id === "string" && id) known.add(name + "/" + id);
}
function fail(message) { console.error(message); process.exitCode = 1; }
function check(path, id) {
  if (p.provider !== "cliproxy" && typeof id === "string" && id.startsWith("cliproxy/"))
    fail(path + " still uses " + id);
  if (typeof id !== "string" || !/^[^/\s]+\/\S+$/.test(id) || !known.has(id))
    fail(path + " missing or unregistered: " + id);
}
if (!p.provider || ![...known].some(id => id.startsWith(p.provider + "/"))) fail("Unknown policy provider");
if (p.provider !== "cliproxy" && JSON.stringify(p).includes("cliproxy/")) fail("Leftover cliproxy/ in policy");
if (registry || s.defaultProvider || s.defaultModel) {
  if (!s.defaultProvider || !s.defaultModel) fail("Set settings.defaultProvider and settings.defaultModel");
  else check("settings", s.defaultProvider + "/" + s.defaultModel);
}
function list(path, ids, required = true) {
  if (!Array.isArray(ids) || (required && !ids.length)) return fail("Missing or invalid " + path);
  ids.forEach(id => check(path, id));
}
const router = p.router || {}, channels = router.channels || {};
list("router.models", router.models);
for (const id of router.models || [])
  if (!["official", "oc", "sqface"].includes(channels[id])) fail("Missing or invalid channel: " + id);
for (const id of Object.keys(channels))
  if (!router.models?.includes(id)) fail("Stale router.channels key: " + id);
const tiers = p.tiers || {}, roles = p.roles || {};
for (const name of ["intelligence", "commander", "worker", "heavy", "light", "vision"]) {
  const t = tiers[name] || {}, path = "tiers." + name;
  list(path + ".models", t.models, name !== "vision");
  for (const key of ["fallbackChain", "imageModels"]) if (key in t) list(path + "." + key, t[key], false);
  if ("fallback" in t) check(path + ".fallback", t.fallback);
}
const required = "theory critic mainline-supervisor strategist reframer explorer literature numerics ssh web-oracle agy agy-sci model-assessor";
for (const name of [...required.split(" ").map(n => "research-" + n), "agy-advisor"])
  if (!roles[name]) fail("Missing role: " + name);
for (const [name, role] of Object.entries(roles)) {
  check("roles." + name, role.model);
  const t = tiers[role.tier];
  if (!t?.models?.includes(role.model) && !t?.fallbackChain?.includes(role.model)) fail(name + " outside its tier");
}
const pin = env.PI_RESEARCH_SUPERVISOR_MODEL?.trim();
console.log("PI_RESEARCH_SUPERVISOR_MODEL:", pin ? "exported" : "unset or empty");
if (pin) {
  const base = known.has(pin) ? pin : pin.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
  check("supervisor", base);
  if (base !== roles["research-mainline-supervisor"]?.model) fail("Supervisor differs from policy role");
}
const {normalizeModelIdentity} = require("./extensions/research-loop/src/model-identity.mjs");
const [a, b] = ["research-theory", "research-critic"].map(name =>
  normalizeModelIdentity(roles[name]?.model).family);
console.log("Theory / critic:", a, b, !a || !b ? "unknown family" : a === b ? "correlated" : "distinct families");
if (!process.exitCode) console.log("Model references OK");
'
```

Fix errors and rerun until exit 0. Treat an unknown family as unverified. An unset supervisor is acceptable only when supervision is off. This check compares configured IDs, without testing credentials, endpoint access, project consent or actual model responses.

## Step 4 — Make subagents available on the first turn

For eager tool activation with bounded concurrency, create the optional preferences only if absent. Preserve user overrides.

```bash
file="$PI_RESEARCH_AGENT_DIR/extensions/subagent/config.json"
if [ ! -e "$file" ] && [ ! -L "$file" ]; then
  mkdir -p "$PI_RESEARCH_AGENT_DIR/extensions/subagent"
  cat > "$file" <<'EOF'
{
  "globalConcurrencyLimit": 3,
  "maxActiveAsyncRunsPerSession": 8,
  "maxSubagentSpawnsPerRun": 24,
  "maxSubagentSpawnsPerSession": 48,
  "maxSubagentDepth": 2,
  "toolActivation": "eager"
}
EOF
else
  echo "Preserving $file"
fi
```

If the user requested `agy-advisor`, check `command -v agy` and `agy models`. Obtain authorization before sending any content for inference.

## Step 5 — Launch and verify services

For install-only requests, return the applicable commands without starting services. Otherwise, use the checkout root in each terminal with the same `HOME`, `PI_RESEARCH_AGENT_DIR` and Step 3 launch environment. Keep `PI_DASHBOARD_PORT` consistent.

**Standalone (`--host-only`)** — Start `./bin/pi-research-host` and use `./bin/pi-research` in a second terminal. See `./bin/pi-research host help` for host commands. Skip Dashboard and Sync.

**Dashboard** — Start `./bin/pi-research-dashboard` first. In another terminal, verify HTTP 200 and the private token file before starting Workbench Sync. Stop if either check fails.

```bash
code=$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PI_DASHBOARD_PORT:-8000}/")
echo "Dashboard HTTP $code"
if [ "$code" = 200 ] && [ -s "$HOME/.pi/dashboard/local/token" ]; then
  ./bin/pi-research-workbench-sync --dry-run && ./bin/pi-research-workbench-sync
else
  echo "Check Dashboard and its token before starting Sync."
fi
```

Verify the expected loopback listeners from Step 0. For a requested demo, run `node scripts/create-demo-project.mjs "<ABSOLUTE_DEMO_PATH>"`. The new directory name must contain `demo` or `演示`.

## Step 6 — Resolve failures and report results

| Symptom | Action |
| --- | --- |
| Existing settings, nonempty agent directory or Dashboard destination | Use a confirmed fresh location. Keep existing state intact. |
| Locked npm repair refused | Inspect `$PI_RESEARCH_AGENT_DIR/npm`. Obtain approval before archiving or replacing any files. |
| Private Dashboard token required | Verify Dashboard started under the same `HOME` and owns a private, regular token file. Never print its contents. |
| Chat works but dispatch fails or uses `fallback-rule` | Recheck full policy IDs, channel keys and the router gateway in the actual launch environment. Repeat Step 3. |

Report the checkout path, branch and commit, agent directory, installation mode, eager activation, and results of each check. Include the selected model IDs, registry path or pending login, family verdict, router status and supervision status. Distinguish configured models from live calls. List running services or launch commands, pending user steps and any failures. For remote Dashboard access, suggest `ssh -L 8000:127.0.0.1:8000 <host>` with the actual port.
