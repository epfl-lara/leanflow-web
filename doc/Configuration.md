# Configure LeanFlow Web

Start with the [installation guide](LemexWeb.md#install-and-run). Put settings in your private `.env`, then run `node --env-file=.env server/studio.mjs`. Changes take effect after a restart.

## Provider and server settings

RCP (`https://inference.rcp.epfl.ch/v1`) is the default provider. To use Lemex, add your personal API key. In **Assistant settings → Provider**, users can keep **EPFL RCP (default)** or choose **Another provider** and enter a public HTTPS API base URL and that provider's key. Other providers must support the Responses API and authenticated model listing; Chat Completions-only inference is not supported. Assistant runs, automatic setup repairs, and chat titles use the selected account connection. A newly saved provider applies to new requests; already running requests keep their connection. Queued runs fail if their provider changes before execution. The web app does not use a shared `LEMEX_API_KEY`.

Keys and their endpoints are encrypted together. Updating a connection requires entering its key; changing the URL never forwards an existing key to a new host. Existing RCP keys remain valid without a migration or re-entry. Saved model shortlists are kept separately for each provider endpoint, so switching back to RCP restores its list. `LEMEX_BASE_URL` remains available as an operator override for the default endpoint in existing installations.

LeanFlow reads RCP's `/key/info` metadata to use the key's reported `max_parallel_requests` allowance. Keys with a higher allowance can run separate chats at the same time, within the server's agent and worker capacity. A missing, invalid, or unavailable limit defaults to one task at a time. Limits are cached for five minutes; failed lookups retry after 30 seconds. Waiting chats and setup repairs remain cancellable, and chat naming waits behind foreground work. Different keys and custom providers keep their own capacity. This coordination applies within one LeanFlow server; other applications using the same key can still cause a provider limit. The app does not infer a subscription tier from a name or key prefix or change the selected model.

Separate chats can work in the same project. Each chat has one active run; sending another message there updates that run. To start independent work, open **New chat**. Work on different files when possible: if a file changed since a chat captured it, that chat's live edits pause instead of overwriting the saved version. Independent verification checks its candidate against the current permitted project context. Finished review-first candidates can be applied while another chat runs, but retain their original context checks and cannot overwrite newer saved files. Wait for other project runs to finish before changing configuration or undoing edits.

Automatic RCP chat naming starts after the first run finishes and its worker releases the key; it occupies no naming slot while that run is active. A cancelled run keeps its prompt-based title. Once requested, naming waits up to 15 seconds for a key or naming slot, then offers manual naming or a later retry. Provider requests have a 30-second timeout, with a 45-second limit for the complete naming job. At most three names per account and 18 server-wide may be pending; actual naming calls remain limited to two. Closing a suggestion cancels its request when no other viewer or automatic naming task needs it. Automatic naming failures keep the existing prompt-based title; a manual name always wins.

| Setting              | Use                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| `LEMEX_BASE_URL`     | HTTPS provider endpoint; keys are supplied by each account.                                            |
| `LEMEX_HOME`         | Override the packaged Lemex config and model catalog; falls back to `~/.lemex` when no package exists. |
| `STUDIO_MODEL`       | Override the default model, `deepseek-ai/DeepSeek-V4.1-Flash-1017`.                                    |
| `HOST`, `PORT`       | Listen address and port; defaults to `127.0.0.1:8090`.                                                 |
| `STUDIO_DATA_DIR`    | Accounts, projects, chats, and caches; defaults to `.data`.                                            |
| `STUDIO_ORIGIN`      | Exact public HTTPS origin, including a nonstandard port if used.                                       |
| `STUDIO_MAX_WORKERS` | Maximum active workers; defaults to `6`.                                                               |
| `LEMEX_WORKER_IMAGE` | Worker image; defaults to `lemex-web-worker:local`.                                                    |

See [`.env.example`](../.env.example) for a ready-to-edit file. `npm start` and `npm run dev` do not load `.env` automatically. Exported environment variables override values loaded with Node's `--env-file`.

## Back up before upgrading

The activity database now stores proof changes separately from run metadata. Before upgrading, make a consistent SQLite backup of the configured data directory. SQLite's backup command works while the server is running:

```sh
studio_data_dir="${STUDIO_DATA_DIR:-.data}"
mkdir -p .runtime
sqlite3 "$studio_data_dir/activity.sqlite" ".backup '.runtime/activity-before-update.sqlite'"
```

Keep the backup private. Apply a service update during an idle restart. If you roll back to an older release that expects inline proof changes, restore its matching database backup while the service is stopped. An older release cannot read the migrated change rows. Restoring the backup also rolls back activity recorded after it was created.

Back up project files, retained history, and `workspaces.sqlite` together while project work is idle, or use a consistent filesystem snapshot. Restore that matching set with the service stopped. Restoring the workspace database alone over newer files can resurrect old recovery records and pause affected projects to protect their later edits. Do not delete those records or bypass their version checks.

Before rolling back to a release that supports only the older recovery format, finish or recover all pending file updates with the current release. New recovery records store source bytes in private files and use version 2 metadata. Older releases cannot recover those records. Keep the current release and its matching recovery files until recovery finishes.

New shared-cache certificates use separate immutable entries. Existing active projects retain their dependency bindings. Allow disk space for both generations, and remove old entries only after confirming that no project or active worker uses them.

## Search service

The Search panel uses the hosted LeanExplore HTTP API by default. It does not run `lean-explore data fetch`. Opening a result locally reads the project's installed sources; it does not require a local search index.

To use your own compatible search service, set `STUDIO_LEANEXPLORE_URL` to its full HTTP search endpoint. The service must accept `GET` requests with `q` and `limit` parameters and return LeanExplore v2 JSON results. The configured endpoint is used by the Search panel; assistant MCP tools keep their own configuration.

LeanExplore's local backend requires `lean-explore[local]`, `lean-explore data fetch`, and embedding/reranker models. Its `lean-explore mcp serve --backend local` command provides MCP, which is a different protocol from the Search panel's HTTP API. Provide an HTTP adapter for that backend before configuring this setting. See [LeanExplore's local backend guide](https://github.com/justincasher/lean-explore/blob/main/docs/local-backend.md).

## Adjust capacity

### LaTeX compilation

Build the optional TeX worker image separately from the Lean worker:

```bash
bash scripts/build-tex-worker.sh
```

The default image name is `leanflow-tex:local`. To use another name, set `STUDIO_TEX_IMAGE` when building and in the server environment. The server resolves that tag to an immutable image ID before compiling. A missing TeX image leaves Lean features available and shows an actionable message in the PDF panel. Build a new image tag for an upgrade and change the server setting during an idle restart. Rebuild the image to enable the [larger LaTeX inputs and PDFs](UsingLeanFlow.md#edit-and-compile-latex).

This worker includes latexmk, pdfLaTeX, BibTeX, common LaTeX/math/TikZ packages, and PDF text extraction. Builds run without networking, provider credentials, Lean dependencies, or a shared home directory. Project recipes are ignored and shell escape is disabled. Only bounded source inputs are copied into a disposable working directory. The compiler writes to temporary memory storage; the server validates bounded artifact transfers before saving PDFs, extracted text, and reports outside project sources. Recent build history and the last successful PDF are retained per project. Permanently deleting a chat also deletes its candidate TeX builds.

TeX shares the normal worker pool and its CPU, RAM, and process limits. A project has at most one build at a time. The two-minute build deadline includes waiting for capacity. Leave worker headroom for interactive editing and agents: a compiling assistant already occupies its own worker. The first version supports pdfLaTeX/BibTeX only; unsupported engines are reported instead of silently substituted.

### Worker capacity

Each account may have up to `STUDIO_MAX_AGENT_QUEUE_PER_USER` waiting assistant tasks (default 4), within the shared `STUDIO_MAX_AGENT_QUEUE` limit (default 12). This waiting limit covers chats and assistant setup repairs. Running task concurrency keeps its separate server and provider limits. Cancel an unused waiting task to make room for another.

Use the `STUDIO_MAX_*` settings in [`.env.example`](../.env.example) to set editor, agent, search, worker, and queue limits. Set `STUDIO_WORKER_CPUS` and `STUDIO_WORKER_MEMORY` for each worker; defaults are 2 CPUs and 4 GiB.

Optional remote pure checks use `STUDIO_CLUSTER_CONFIG`, an absolute path to a protected controller JSON file. Execution stays local when it is unset or its mode is `off`. See [distributed execution](DistributedExecution.md) for enrollment, independent worker budgets, shadow checks and rollout limits. Certified remote editors additionally require `editors.placement: "prefer"` and exact environment qualification; follow [remote editor operations](RemoteEditors.md). Agents and terminals use the coordinator.

Workers have hard CPU, memory, and process limits. Their combined RAM and swap allowance equals the memory limit, so workers cannot use host swap. These limits cover the whole worker process tree, including Lean, Lake, native tools, and assistant commands. Project settings cannot raise the worker's hard limit. LeanFlow does not add a fixed `-M1536` or `-j1` to project Lake files: a per-process Lean limit can reject larger proofs and does not bound all the processes in a build.

At startup, LeanFlow limits the total worker memory allowance to 75% of the RAM reported by Docker. Set `STUDIO_WORKER_MEMORY_BUDGET` to a smaller Docker memory size, such as `8g`, when sharing the host with other services. The budget cannot exceed that 75% ceiling. With the editor profile unset, the number of available slots is the smaller of `STUDIO_MAX_WORKERS` and the budget divided by `STUDIO_WORKER_MEMORY`, rounded down. A smaller editor profile allows more containers, while every launch still charges its actual RAM limit; see [editor capacity](#editor-capacity-and-memory). For example, exactly 16 GiB of reported RAM allows three 4 GiB slots, leaving 4 GiB for the app and system. If one worker cannot fit, or Docker cannot report or enforce memory and swap limits, workers stay unavailable with an actionable configuration error.

Editors and terminals use interactive slots; agents, toolchain installation, setup, TeX, and proof checks use batch slots within the same total budget. `STUDIO_RESERVED_INTERACTIVE_WORKERS` defaults to 1, which batch jobs cannot occupy. `STUDIO_RESERVED_BATCH_WORKERS` defaults to 3, which editors and terminals cannot occupy. Effective reserves shrink when the memory allowance leaves fewer slots, keeping both classes usable; a single-slot host has no simultaneous separation. Full kernel checks use up to three batch slots and their combined CPU and RAM. Full checks keep priority once the slots they need can become available. If open sessions or agents prevent a check from starting, bounded one-slot jobs can use the remaining capacity; they stop entering that gap once those holders leave. Bounded jobs can also use spare capacity while another full check finishes its exclusive export. New agents and work without a deadline cannot use this exception. Stop cancels waiting work without interrupting other projects.

A running Ask & Search assistant with LaTeX tools protects one additional shared compiler slot from other work. Its compiler inherits the assistant’s priority so it can finish even when a full check is waiting for the assistant to release its slot. The compiler uses the same total CPU and memory budget; this reserve adds no extra workers. With fewer than two effective batch slots, Ask & Search still works and the LaTeX tool explains that compilation must run from the project PDF panel after the assistant finishes.

The authenticated `/api/session` response reports the effective slot count, memory budget, class limits, active slots, and queue counts in `runtime`. `STUDIO_MAX_TERMINALS` defaults to 2 across the server; `STUDIO_MAX_TERMINALS_PER_PROJECT` defaults to 1. Editor and terminal settings are upper bounds, subject to shared interactive capacity. Startup logs explain when the effective interactive limit is smaller than the configured editor maximum. A terminal refuses startup before making a private copy when that class is full; a terminal queued for shared capacity displays a waiting notice. For example, with seven effective workers and the default reserves, four editors can stay open while a full check uses three slots; opening a terminal then requires closing an unused editor. All waiting work shares `STUDIO_MAX_WORKER_QUEUE`; when that queue has at least two places and reservations are enabled, each class leaves one waiting place available for the other.

`runtime` counts the coordinator's workers. With distributed editors enabled,
`capacity.editors` also includes eligible, qualified remote slots. Measure actual
per-host placement alongside those local counters; the
[accepted distributed rollout](releases/2026-11-16-remote-editors.md) observed
nine local and six remote editors at the same time.

There is no memory limit that fits every Lean project. To support larger projects, increase `STUDIO_WORKER_MEMORY`; the shared budget then permits fewer simultaneous workers. Measure representative repositories, including cold builds and full proof checks. The automatic budget applies to one LeanFlow runtime; it does not reserve RAM against unrelated processes or another installation. Reduce its budget for shared hosts and other concurrent runtimes. Apply changes during an idle restart, then check the intended workload and provider quotas. A larger server needs its own capacity settings and a load test.

Project setup allows 30 minutes for its own Lake build. Large imported repositories can need longer. Set a bounded timeout in the private environment file, for example 90 minutes:

```dotenv
STUDIO_SETUP_BUILD_TIMEOUT_MS=5400000
```

Lean checks use the setup build timeout by default. Set `STUDIO_CHECK_TIMEOUT_MS` to override it. Specialized Lemex setup repair has a separate 15-minute execution deadline, starting after an assistant slot and its RCP key are available; queue time does not consume it. Worker startup and the repair itself share that budget. Set `STUDIO_SETUP_REPAIR_TIMEOUT_MS` to adjust it. These deadlines are bounded to six hours, and Stop remains available while work is queued or running.

The maximum is 6 hours. Editors, assistant runs and proof verification use their own limits. Longer builds also need enough worker RAM; measure representative repositories and leave headroom for every worker that can run together. Review `STUDIO_MAX_WORKERS`, `STUDIO_WORKER_CPUS` and `STUDIO_WORKER_MEMORY` together before an idle restart.

Bulk source uploads and saves share `STUDIO_MAX_SOURCE_REQUESTS` slots (default 2, at most 1 per account by default). Known uncompressed requests up to 3 MiB have a separate bounded lane: `STUDIO_MAX_SMALL_SOURCE_REQUESTS` defaults to 8, with at most 2 per account. This keeps ordinary saves available while large uploads run. Compressed and unknown-length requests use bulk capacity. Both lanes include body parsing and queued writes, even after a parsed request disconnects. Keep bulk capacity low when worker memory is tight. A busy request returns a retryable message and preserves the editor's unsaved buffer.

With the default configuration, the assistant prefers DeepSeek-V4.1-Flash-1017. When the model supports these levels, **Ask & Search** and **Informalize** default to `high` reasoning. **Proofs**, **Formalize**, and **Optimize** default to `max`. Otherwise it uses the model's advertised default; fixed-reasoning models receive no explicit override. Explicit supported choices, including the provider-default option, take precedence and are kept separately for each provider, model and mode while the assistant is open. Its bundled preferred models also include DeepSeek-V4.1-Flash, Qwen3.8-Flash-Next, Qwen3.8-27B, GLM-5.3-Flash, and Leanstral-2603. A model is offered only when the account's key exposes it. If the preferred model is unavailable, the default is the first available model in Lemex's priority order.

The server runs native Lemex discovery in a temporary private home. The authenticated `/models` list supplies model candidates. RCP's deployment metadata supplies its verified reasoning options; other providers use their advertised options, with no RCP assumptions or invented reasoning values. Custom catalogs are fetched through a bounded HTTPS transport that pins public DNS addresses and rejects redirects, then normalized by the installed Lemex runtime through a temporary local catalog server. Catalogs are kept in memory for five minutes and are isolated by account, endpoint and effective key. Changing a provider or key invalidates that account's cached access automatically. Use **Assistant settings → Models available with your key → Refresh models** after provider permissions change. A discovery error does not grant access to the bundled fallback catalog. Listing a model does not guarantee that a provider will permit inference; inference failures are reported without substituting another model or provider.

Model and effort choices apply while the assistant is open. Reopening a project restores its available default. Refreshing access preserves a selected model and effort if both remain available. The same account catalog controls assistant runs, queued run admission, setup repair, and chat titles. The worker receives that catalog and uses the selected model’s context limit. Models without adjustable reasoning have the effort selector disabled.

## Accounts and personal API keys

EPFL Microsoft Entra sign-in is optional and disabled by default. See
[EPFL sign-in](EPFLSignIn.md) for app registration, linking existing accounts,
and a staged rollout. Invitation tokens continue to work.

The initial owner is also an administrator. In **Assistant settings → Accounts**, the owner can create user or admin accounts. Admins can create user accounts. Regular users cannot administer accounts. Share each generated sign-in token privately; the app shows it once. Projects, chats, and provider keys remain account-scoped, including for admins.

At first sign-in, choose **Continue without a key** to use the Lean workspace or **Set up API key** to connect Lemex. You can also open the Lemex panel later and choose **Set up API key**. The server checks access with a non-inference `/models` request before saving the key. To replace it, use **Assistant settings → Your Lemex API key**. A failed validation preserves the previous key. Running requests keep their current credential; new requests use the replacement.

Keys are stored as account-bound AES-256-GCM ciphertext in `.data/providers`, with private file permissions. Encryption depends on `.data/auth/session.key`: back up that file together with the data directory. Losing or rotating it requires entering saved provider keys again. APIs return only saved/not-saved status, never the stored key. The server process can decrypt keys to run Lemex; retain the trusted-collaborator deployment model.

Assistant live updates allow up to `STUDIO_MAX_EVENT_STREAMS` connections across the server (default 256), with up to `STUDIO_MAX_EVENT_STREAMS_PER_USER` per account (default 16). Extra live connections receive a retryable busy response. The browser retries failed live connections with increasing delays, then uses cursor polling after three failures. Closing an unused tab releases its place; polling remains available while live connections are full. Review both limits for the number of expected users and open chats.

For a temporary relay that buffers SSE, set `STUDIO_EVENT_TRANSPORT=poll`. Assistant events and reasoning history then use bounded JSON cursor replay. Ordinary deployments retain SSE by default.

The explicit paid provider smoke scripts require `STUDIO_SMOKE_API_KEY` set to your own key. They seed only an isolated fixture account and do not copy another account’s saved key.

### Create an account from the command line

Run from the checkout, using the same environment file as the server:

```bash
node --env-file=.env scripts/add-user.mjs "Collaborator name" user /private/path/collaborator.token
```

Share the private token file securely. Use `admin` instead of `user` to appoint an administrator from the server. Each account has its own projects and chats. For a service installation, use `--env-file=.data/server.env` instead.

## Run as a service

Follow [Run as a service](Hosting.md#run-as-a-service) for the systemd setup, environment file, and logs.

## Use an HTTPS address

Start with [Hosting](Hosting.md#set-up-a-shared-https-address) for DNS, certificates, and network access. If you need a standalone proxy, the supplied [Caddyfile](../deploy/Caddyfile.example) and [Docker proxy service](../deploy/leanflow-proxy.service) keep the app on `127.0.0.1:8090`.

From the app directory, prepare the proxy:

```bash
proxy_config="$HOME/.config/leanflow-web/proxy"
install -d -m 700 "$proxy_config" "$proxy_config/certs" \
  "$HOME/.local/share/leanflow-web/proxy/data" \
  "$HOME/.local/share/leanflow-web/proxy/config"
cp deploy/Caddyfile.example "$proxy_config/Caddyfile"
docker pull caddy:2
printf 'CADDY_IMAGE=%s\n' "$(docker image inspect --format '{{index .RepoDigests 0}}' caddy:2)" \
  > "$proxy_config/proxy.env"
chmod 600 "$proxy_config/Caddyfile" "$proxy_config/proxy.env"
cp deploy/leanflow-proxy.service ~/.config/systemd/user/
```

Replace `lean.example.org` in the private Caddyfile with your hostname. Point its DNS at the server and allow TCP 80/443 through the intended network. Caddy's default automatic certificate setup requires publicly reachable challenge ports; see [Caddy's HTTPS setup](https://caddyserver.com/docs/automatic-https). With an existing certificate, save its chain as `certs/fullchain.pem` and its private key as `certs/privkey.pem` under the private proxy directory, restrict both files to the service account, and enable the example `tls` line.

Set `STUDIO_ORIGIN=https://lean.example.org` with your hostname in `.data/server.env`. Wait for chats, checks, and project setup to finish, then:

```bash
systemctl --user daemon-reload
systemctl --user restart leanflow-web.service
systemctl --user enable --now leanflow-proxy.service
```

Open the HTTPS address from another computer and check sign-in, editor diagnostics, and live chat. The configured origin becomes the write/sign-in address; the old HTTP tunnel is no longer accepted. Tokens are still required. Check proxy failures with `journalctl --user -u leanflow-proxy.service`.

## Share imported dependencies

Imported and uploaded projects with Mathlib can share dependencies with other
projects in the same account. The cache matches the pinned Lean release, every
Git dependency revision, the worker image, and Lake build settings. TOML project
names and root target names can differ. Executable `lakefile.lean` configurations
must match exactly.

Setup downloads available compiled files in a separate workspace and finishes
the dependency builds while that workspace is writable. It then repeats the
builds and checks library imports with dependencies mounted read-only before
making an entry available. Private dependency setup passes the same build replay
check. Projects and assistant runs mount shared packages and downloaded artifacts
read-only. Proof sources, project builds, and new cache artifacts stay private.

Local dependencies, custom package directories, and configurations that need
other project files keep their private setup path. Failed shared preparation also
falls back to private setup. Changing dependency configuration requires preparing
the project again; existing assistant snapshots retain their original cache.

Every project also passes a separate Lean proof check before it becomes ready.
The check imports its supported libraries without compiling unfinished user proofs.
With automatic repair enabled (the default), an environment failure asks Lemex to
repair an isolated copy, then tests the original project again. Repair preserves
valid Lean and dependency pins and proof sources. A failed recheck leaves the
project unavailable with an error instead of marking it ready.

This applies when preparing projects after starting the updated server. Existing
projects and running workers are not migrated or deleted. Restart only when active
proof runs and setup have finished. Cache entries are retained; do not delete them
while projects or snapshots reference them.

## Local Lean books

Download the three official Lean books once:

```bash
node scripts/install-lean-books.mjs
```

This installs HTML, styles, images, fonts, and chapter text in `.runtime/books`. Browsing and searching use these local files, without fetching the websites or calling a model. Each assistant run receives private chapter-text copies in its isolated worker home.

To use another location, install with `node scripts/install-lean-books.mjs --dir /path/to/lean-books` and set `STUDIO_BOOKS_DIR=/path/to/lean-books` before starting the server. To import existing downloaded HTML, add `--source /path/to/downloads`. That directory must contain `functional-programming`, `theorem-proving`, and `reference` subdirectories, each with its own `index.html` and relative assets. Symlinks are rejected.

Existing installed books are preserved. Install into a new directory for a refreshed snapshot, then change `STUDIO_BOOKS_DIR` when the server can be restarted after active work finishes. The reader reports the book's documented Lean version. It does not change project toolchains. Upstream scripts are disabled in the embedded reader; use the panel's local chapter search.

## Keep data and credentials private

Back up your data directory (`.data` by default) while the server is stopped or from a consistent snapshot. It contains project sources, account tokens, saved provider settings, and chats. Dependency caches take several gigabytes; keep them while projects or runs use them.

Never commit `.env`, `.data`, tokens, or certificate keys. Use trusted collaborators and repositories: imported project code and assistant tools can access the assistant worker's provider key. Read [SECURITY.md](../SECURITY.md) before exposing the server to additional users.

## Editor capacity and memory

Set `STUDIO_MAX_EDITORS` for simultaneous Lean editors on the coordinator.
Enabled, certified workers add editor slots. To limit active editors site-wide,
set `STUDIO_MAX_TOTAL_EDITORS` to a positive integer. For example, with a limit
of 22, a 23rd eligible connection waits for an editor to finish. Leaving the
variable unset uses the sum of local and remote capacity. Each editor still
needs a worker with enough CPU and memory for its project.
See [remote editor operation](RemoteEditors.md).
Each open project can start a Lean language server. `STUDIO_MAX_EDITORS_PER_USER`
and `STUDIO_MAX_EDITORS_PER_PROJECT` keep one account or project from consuming
all connections. The per-user default is `STUDIO_MAX_EDITORS`. Files opened
in the same project and browser tab share a connection. A second browser tab
can start its own. For a group working in one project, size the per-project
limit for the group. A connected, authorized participant can keep their place
without an elapsed waiting deadline when `STUDIO_EDITOR_QUEUE_WAIT_MS=0`.
See [waiting for an editor](RemoteEditors.md#waiting-for-an-editor).

`STUDIO_EDITOR_MEMORY` and `STUDIO_EDITOR_CPUS` optionally give the fixed
`lake serve --` command its own limits for managed single-file workspaces.
Repository editors retain their ordinary worker size, so importing a larger
research project does not silently reduce its RAM. Unset values retain ordinary
worker limits. Builds, assistants and terminals keep `STUDIO_WORKER_MEMORY` and
`STUDIO_WORKER_CPUS`. Changing an editor limit does not move editors to remote
check workers. CPU limits allow individual bursts; they do not create dedicated
CPUs for every connection.

The scheduler checks both worker counts and the sum of running containers' RAM
limits. Full native checks charge up to three ordinary worker allocations.
`STUDIO_RESERVED_BATCH_MEMORY` holds RAM out of interactive admission; unset, it
uses ordinary worker RAM times the effective batch-slot reserve. Count reserves,
the dependent-compiler reserve and the shared memory budget still apply. Inspect
`/api/session` → `runtime.workloads`, `runtime.availability` and `runtime.limits`
for effective capacity. `usedMemoryBytes` is admitted RAM, not measured resident
usage. Reported host RAM still leaves at least 25% outside the worker budget.

For example, a 45-GiB budget with 3-GiB editors and an 18-GiB batch reserve allows
at most nine single-file editors by memory, while preserving one 18-GiB native
check. Repository editors at 6 GiB each reduce that total. This also
requires enough total slots and editor connections. A private terminal consumes
ordinary worker RAM from the interactive allowance. Additional assistants and
checks queue when their own required resources do not fit.

Measure real project diagnostics before applying a smaller editor allocation.
A Mathlib import can be killed without stopping its parent language server, so
successful WebSocket initialization alone is insufficient. Larger research
projects can require a higher editor limit and fewer simultaneous editors.
See [the availability measurements](releases/2026-11-16-availability.md).
