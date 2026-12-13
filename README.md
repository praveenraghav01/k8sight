<div align="center">

<img src="build/icon.png" alt="k8sight" width="104" />

# k8sight

**See your whole cluster in one beautiful window.**

A native desktop app (macOS · Windows · Linux), plus a Docker image, for browsing and operating any Kubernetes cluster from your local `kubeconfig`.

[![Build & Release](https://github.com/praveenraghav01/k8sight/actions/workflows/release.yml/badge.svg)](https://github.com/praveenraghav01/k8sight/actions/workflows/release.yml)
[![Latest release](https://img.shields.io/github/v/release/praveenraghav01/k8sight?sort=semver)](https://github.com/praveenraghav01/k8sight/releases/latest)
[![Downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fpraveenraghav01%2Fk8sight%2Fbadges%2Fdownloads.json)](https://github.com/praveenraghav01/k8sight/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-informational)

</div>

![k8sight cluster dashboard](docs/screenshot-dashboard.png)

> [!TIP]
> Grab the latest macOS `.dmg`, Windows `.exe`, or Linux `.AppImage`/`.deb` from the [**Releases**](https://github.com/praveenraghav01/k8sight/releases/latest) page. No build required.

## Features

**Demo mode: try it with no cluster**
- Pick the built-in **demo cluster** (or click **Explore the demo** on the connect screen) to try every feature against a realistic synthetic cluster (sample workloads, including a Pending and a CrashLoopBackOff pod), live metrics, cost allocations, logs, topology, Helm, Argo CD, Flux and Flagger, a Security Center scan, a pod shell and the AI assistant), with **no kubeconfig required**.

**Explore**
- Live cluster dashboard: node/pod health, workload charts, capacity.
- **Costs**: optional OpenCost/Kubecost allocations for namespaces, workloads, and nodes over the last 24 hours, 7 or 30 days, or month to date: totals and idle cost, a stacked **cost over time** chart by namespace (hover a bar for its breakdown), and a per-resource table. Detects the provider Service automatically or uses per-context settings saved locally. When no provider is found, Costs recommends a low-footprint OpenCost Collector install that does not need a separate Prometheus or OpenCost UI.
- Every workload type (Pods, Deployments, StatefulSets, DaemonSets, Services, …) with live CPU/memory, per-container status, and cross-links (namespace → node → pod → owner).
- **Nodes** with live CPU, memory and disk meters, taints and instance type, and every label and taint in the node details.
- Interactive pan/zoom topology graph and a lazy-loaded Custom Resource tree.
- **Helm**: releases with their values and rendered manifests, plus search [Artifact Hub](https://artifacthub.io) and install or upgrade charts from the UI. The desktop app ships its own `helm`, so there's nothing extra to install.
- Sortable resource tables: click any column header to sort by value (CPU, memory, age, restarts, capacity), ascending → descending → off.
- Background auto-refresh that updates data in place: no loader flash, and your selection, active tab, search, scroll and topology pan/zoom are preserved.
- Command palette (⌘K), native title bar with back/forward history, light & dark themes.

**Work side by side**
- **Split screen**: open pages as tabs and arrange them in up to four side-by-side groups. Drag a tab onto another group or a pane edge, press ⌘\ (Ctrl+\), or middle-click / ⌘-click a sidebar item to open it beside the current group. Each tab keeps its own history, namespace filter and selection, and the layout is restored on the next launch.
- **Tabs in windows**: move any tab into its own window (right-click → **Open in new window**, or drag it out), for example onto a second monitor. Tab windows follow the main window's cluster and come back when the app restarts; **Window → Cascade Windows** tidies them up.
- Detail drawers, node details and pod logs sit on the right or at the bottom, whichever suits your screen, and resize by dragging or with the arrow keys.

**Stays up to date**
- The desktop app checks GitHub Releases on launch, downloads a new version in the background and asks to restart. Turn it off, or check manually, in **Preferences → General** (or the app menu).

**Operate**
- Edit and apply YAML; per-row Scale, Rollout restart, and Delete (two-step confirm).
- Pro log viewer: timestamps, per-container or merged streams, regex search, tail size, download.
- Interactive shell: a real TTY into pods (`kubectl exec -it` over WebSocket).
- Port-forward a Service to `localhost`, and a resizable panel with tabs for logs, terminal and YAML.

**Cloud clusters, no CLI**
- One-click **AWS EKS** (SSO, access keys, or assume-role), **Azure AKS** (system browser or `az`), and **Google GKE** (your existing `gcloud` login, browser OAuth, or a service-account key): discover clusters across accounts / subscriptions / projects and merge them into your kubeconfig. Bundled token helpers authenticate at runtime, so *using* imported clusters needs no `aws`/`az`/`gcloud`/`kubelogin`/`gke-gcloud-auth-plugin`.
- On-prem, kind/minikube and any other context work straight from your existing kubeconfig, including clusters reached through a SOCKS proxy (`proxy-url: socks5://…`).

**Security Center**
- Scan running images for CVEs, audit configuration and RBAC risk, and find exposed secrets: reading **Trivy Operator** reports or a **bundled Trivy** binary, so you can scan with nothing installed in-cluster.

**Argo CD** (auto-detected)
- GitOps dashboard, resource-tree View, Applications/AppSets/Projects, and Sync/Refresh/Rollback actions.

**Flux CD & Flagger** (auto-detected)
- Flux dashboard with ready counts, a needs-attention list and recent activity; lists for Kustomizations, HelmReleases, sources and notifications; Reconcile/Suspend/Resume actions.
- Flagger canaries with a live rollout timeline (traffic steps, failed checks, rollbacks) for canary, A/B and blue/green releases, plus Restart, Suspend and Skip analysis.

**AI, bring your own**
- A read-only, tool-using assistant grounded in live cluster data: connect any OpenAI-compatible endpoint (secrets redacted before anything leaves the app).
- Docked coding agents: detects Claude Code, GitHub Copilot CLI, Gemini CLI, Codex and opencode on your `PATH`.
- Doubles as an [MCP](https://modelcontextprotocol.io) server so external agents can inspect the cluster ([details](#connect-ai-agents-mcp)).

## How k8sight compares

k8sight is a **desktop UI for clusters you already have**: closest in spirit to **Lens** and **k9s**, not to a management *platform* like **Rancher**. Rancher runs *inside* your clusters to provision and govern a whole fleet for a team; k8sight runs on your laptop, reads your kubeconfig, and needs nothing installed in-cluster.

| | **k8sight** | **Rancher** | **Lens** | **k9s** |
|---|:---:|:---:|:---:|:---:|
| Category | Native desktop UI | Multi-cluster platform (server) | Desktop UI | Terminal UI |
| Setup | Download & run | Deploy & operate in-cluster | Download, sign in with a Lens ID | Download & run |
| Runs where | Your laptop | In a cluster | Your laptop | Your terminal |
| Cluster lifecycle (provision, upgrade) | ❌ | ✅ | ❌ | ❌ |
| Centralized team RBAC & multi-tenancy | ❌ | ✅ | ❌ | ❌ |
| Built-in security scan (image CVEs, config, RBAC) | ✅ *bundled Trivy* | via add-ons | ❌ | ❌ |
| Cost view (OpenCost/Kubecost) | ✅ | via add-ons | ❌ | ❌ |
| Built-in AI assistant | ✅ *any OpenAI-compatible model* | ✅ *Liz, Rancher Prime* | ✅ *Lens Prism* | ❌ |
| MCP server for your own agents | ✅ *42 read + 12 write tools* | ✅ *Rancher Prime* | ✅ *since March 2026* | ❌ |
| GitOps views | ✅ *Argo CD, Flux, Flagger* | Fleet | Flux | ❌ |
| Try with no cluster (demo mode) | ✅ | ❌ | ❌ | ❌ |
| One-click cloud onboarding (no CLI) | ✅ *EKS, AKS, GKE* | ✅ | AWS & Azure | ❌ |
| No account or sign-in | ✅ | ❌ | ❌ | ✅ |
| Price | Free, open source | Free, open source; Prime is paid | Free tier; Pro for larger orgs | Free, open source |

<sub>AI, MCP and cloud details for Lens and Rancher are from their public docs as of October 2026: [Lens MCP server](https://www.mirantis.com/company/press-center/company-news/lens-launches-built-in-mcp-server-connecting-ai-coding-assistants-to-kubernetes/), [Lens licensing](https://docs.lenshq.io/faq/subscription-and-licensing/), [Rancher Prime AI assistant](https://documentation.suse.com/cloudnative/rancher-ai/latest/en/introduction.html), [Rancher Prime MCP](https://suse.com/c/kubecon-eu-2026-prime-mcp-plug-and-play).</sub>

> [!NOTE]
> Reach for **Rancher** to provision and govern a fleet of clusters for a team. Reach for **k8sight** as a fast local cockpit for clusters you already have: dashboards, logs, shell, topology, security scans and an AI assistant, with nothing to deploy. They coexist happily.

## Quick start

> [!TIP]
> No cluster handy? Launch the app and click **Explore the demo** (or pick the **demo** context) to browse and operate a synthetic cluster. Every feature works, no setup needed.

> [!NOTE]
> To use a real cluster, k8sight shells out to `kubectl` (required on your `PATH`) and needs a working `kubeconfig` (`~/.kube/config`, or set `KUBECONFIG`). The packaged desktop app bundles its own Node runtime; building from source needs **Node.js 20+** (24 recommended).

### Desktop app

Most people just [download a build](https://github.com/praveenraghav01/k8sight/releases/latest). To build it yourself:

```bash
npm ci && npm ci --prefix client
npm run dist        # builds the UI and packages for the current OS → release/
```

| OS | Artifact |
|----|----------|
| macOS | `k8sight-macos.dmg` (Apple Silicon) |
| Windows | `k8sight-windows.exe` (NSIS) |
| Linux | `k8sight-linux.AppImage` and `k8sight-linux.deb` |

> [!IMPORTANT]
> The **macOS** app and its `.dmg` are **Developer ID–signed and notarized**: open the `.dmg`, drag k8sight to Applications, and it launches normally. Run it from Applications so it can update itself. **Windows** builds are unsigned, so in SmartScreen choose **More info → Run anyway**.

### Docker

The image bundles Node, `kubectl`, `kubelogin` and Trivy, and serves the UI + API on port `3001` as the unprivileged `node` user. Build it from this repository (no current image is published):

```bash
docker build -t k8sight .
docker run --rm -p 127.0.0.1:8080:3001 \
  -v "$HOME/.kube:/home/node/.kube:ro" \
  k8sight
```

Open the access link from the container log (`docker logs <container>`): `http://localhost:3001/?token=…`. Use your published port, e.g. `http://localhost:8080/?token=…`. A new token is generated on every start.

> [!WARNING]
> Publish to `127.0.0.1` to keep the API off your network. If you expose it beyond loopback (`-p 8080:3001`, or behind a proxy), list the hostname in `ALLOWED_HOSTS`; the access token still protects it, but treat it like any credential (see [Security](#security)).

<details>
<summary>Docker notes (local clusters, OIDC)</summary>

- **Local clusters** (Docker Desktop / kind / minikube) listen on `127.0.0.1`, which inside a container points at the container itself. Add `--add-host=host.docker.internal:host-gateway` and set the context's `server:` to `https://host.docker.internal:<port>` with `insecure-skip-tls-verify: true`, or just use the desktop app for local clusters.
- **OIDC clusters** (`kubectl oidc-login`): the container can't open a browser, so log in on the host first (`kubectl get nodes`) to cache a token, then mount `~/.kube` **read-write** (drop `:ro`) so kubelogin can refresh it.
- Kubeconfigs created by `aws eks update-kubeconfig`, `az aks get-credentials`, or GKE reference their own exec plugins, so those CLIs must be on `PATH` inside the container.

</details>

### From source (development)

```bash
npm install && npm install --prefix client
npm run dev         # UI on http://localhost:3000, API on :3001
```

For a single-port production run: `npm run build && npm start`, then open the **access link** the server prints (`http://127.0.0.1:3001/?token=…`). In dev, open the same link on port 3000.

## Usage

1. **⌘K** (Ctrl+K): jump to any view, cluster, or action; the toolbar's back/forward arrows retrace your steps.
2. **Pick a context**: the searchable sidebar selector switches clusters; pin favourites to the left rail.
3. **Add a cloud cluster**: the **+** button → **AWS**, **Azure**, or **GKE** discovers and merges clusters into your kubeconfig.
4. **Click a row**: opens the detail drawer (with live pod metric graphs); the **⋮** menu has Details, Logs, Terminal, Edit YAML.
5. **Work side by side**: **⌘\** (Ctrl+\) splits the current group, **⌘W** (Ctrl+W) closes the current tab in the desktop app, and right-clicking a tab offers **Open in new window**.
6. **AI & agents**: launch from the toolbar; configure in **Preferences → AI / External Tools**.

## Connect AI agents (MCP)

The app is also an [MCP](https://modelcontextprotocol.io) server exposing the same capabilities as the UI: **42 read tools** (contexts, resources, logs, events, topology, metrics, Helm, CRDs, costs, Security Center findings, Argo CD, Flux and Flagger) plus **12 write tools** (`switch_context`, `apply_yaml`, `delete_resource`, `scale_workload`, `rollout_restart`, `sync_argocd_app`, `refresh_argocd_app`, `reconcile_flux_resource`, `suspend_flux_resource`, `restart_canary`, `suspend_canary`, `set_canary_skip_analysis`). Tools carry MCP `readOnlyHint` / `destructiveHint` annotations so clients can ask before changes.

> [!NOTE]
> - Agents need the **MCP access token** from **Preferences → MCP Server** (copy the ready-made command there). It only allows MCP tools: no shells, no local commands, and no changes unless write access is on. **Rotate** it to disconnect every configured agent.
> - Write tools are **off by default**. Enable them in **Preferences → MCP Server → Write access**, or start with `MCP_ALLOW_WRITE=1`. Reconnect the agent to pick up the new tool set.
> - **Secret values are redacted** for agents (`<redacted>`), including Secret-looking Helm values. Raw values can be allowed in **Preferences → MCP Server → Secret values**.

**HTTP** (recommended): while the app runs, agents connect to `http://localhost:3001/mcp` with the token:

```bash
claude mcp add --transport http k8sight http://localhost:3001/mcp \
  --header "Authorization: Bearer <token from Preferences → MCP Server>"
```

**Stdio**: for agents launched by command; the app must be running. The bridge reads the token from the app's settings automatically (or `K8SIGHT_MCP_TOKEN`):

```jsonc
{
  "mcpServers": {
    "k8sight": {
      "command": "node",
      "args": ["/absolute/path/to/k8sight/mcp-stdio.js"],
      "env": { "MCP_API_BASE": "http://127.0.0.1:3001", "MCP_ALLOW_WRITE": "0" }
    }
  }
}
```

All tools act on the **currently selected context**. Run the bridge standalone with `npm run mcp`.

## Configuration

| Variable | Purpose | Default |
|----------|---------|---------|
| `KUBECONFIG` | Path to kubeconfig | `~/.kube/config` |
| `LLM_BASE_URL` | OpenAI-compatible endpoint for the AI assistant | none |
| `LLM_API_KEY` | API key for the assistant (also settable in Preferences → AI) | none |
| `LLM_MODEL` | Model the assistant requests | none |
| `MCP_ALLOW_WRITE` | Enable MCP write/destructive tools | `0` (read-only) |
| `MCP_API_BASE` | API base URL the stdio MCP bridge targets | `http://127.0.0.1:3001` |
| `HOST` | Interface the backend binds | `127.0.0.1` (Docker sets `0.0.0.0`) |
| `ALLOWED_ORIGINS` | Extra browser origins allowed to call `/api` and `/mcp` (comma-separated) | none |
| `ALLOWED_HOSTS` | Extra `Host` names accepted besides `localhost` / `127.0.0.1` (e.g. a reverse proxy) | none |
| `K8SIGHT_API_TOKEN` | Fixed UI access token instead of a random one per start (development only) | random |
| `K8SIGHT_MCP_TOKEN` | MCP token for the stdio bridge (otherwise read from the app's settings) | from settings |
| `K8SIGHT_PORT` | Backend port | `3001` |

## Security

> [!IMPORTANT]
> The API and the `/ws/exec` shell carry your kubeconfig's full read/write access, so every request must carry an **access token**. Other local processes, other users on the machine and web pages don't have it.

- **Access token on everything**: every `/api`, `/mcp` and `/ws/exec` request needs a token. The desktop app creates a new one each launch and hands it only to its own window; browser/Docker runs print it in the startup link.
- **Separate, restricted MCP token**: agents use their own token. It can't open shells, run local commands, change k8sight's settings or read the assistant's API key, and can only change the cluster when write access is on. Secret values are redacted for it by default.
- **Host allow-list**: only `localhost` / `127.0.0.1` (plus `ALLOWED_HOSTS`) are accepted, which blocks DNS-rebinding attacks from web pages.
- **Loopback by default**: binds `127.0.0.1`; set `HOST=0.0.0.0` only to expose it deliberately (the Docker image does this so its published port works).
- **Same-origin only**: a page on another origin can't drive the API or the exec WebSocket.
- **AI data handling**: the built-in assistant only talks to `https://` endpoints (plain `http://` only for a model on localhost). Before anything is sent to the model or to MCP agents, k8sight strips escape codes and invisible characters, masks credentials and personal data (private keys, tokens, cloud keys, passwords in URLs and settings, emails, card numbers, secret-looking env values), and marks cluster text as untrusted data so it can't pass as instructions. Masking is pattern-based, so treat logs as potentially sensitive anyway.
- **Credential files are owner-only**: kubeconfigs, `~/.aws/credentials` and k8sight's own config are written `0600` (folders `0700`), and older files are tightened on startup.
- **Verified downloads**: Trivy and Helm (and kubectl, kubelogin and Trivy in the Docker image) are pinned versions checked against SHA-256 hashes committed in this repository. Release builds fail without macOS signing, and every release includes `SHA256SUMS.txt`.

## Architecture

- **Backend** (`server.js`): Express + `@kubernetes/client-node`; REST API, a `/ws/exec` WebSocket for shells, short-TTL caches, and `kubectl`/`helm` fallbacks. In production it also serves the built UI.
- **Frontend** (`client/`): React + Vite; same-origin `/api` + `/ws/exec`, a workspace of tabs and split groups (`lib/workspace.js`), xterm.js terminal, ⌘K palette, token-driven theming.
- **Cloud** (`aws-eks.js`, `azure-aks.js`, `gke.js` and the `*-token.js` helpers): CLI-free EKS/AKS/GKE discovery, kubeconfig merge, and native runtime auth via bundled token helpers.
- **Security** (`trivy-scan.js`): reads Trivy Operator reports or runs a bundled Trivy binary.
- **Desktop** (`electron/`): Electron shell that runs the backend as a utility process and self-updates via `electron-updater`. Released macOS builds are **Developer ID–signed and notarized** by the [`Build & Release`](.github/workflows/release.yml) workflow (`after-pack.cjs` ad-hoc-signs local dev builds); all three OSes are published on a `v*.*.*` tag.

## Troubleshooting

- **"No kubeconfig loaded"**: ensure `~/.kube/config` exists or set `KUBECONFIG`.
- **Metrics show a dash instead of a value**: the cluster needs **metrics-server** installed.
- **Node Disk meter is empty**: disk usage comes from Prometheus (node-exporter). CPU and memory fall back to metrics-server, disk doesn't.
- **Costs show no provider**: follow the OpenCost Collector install command in Costs, or connect an existing OpenCost/Kubecost Service. The recommended Collector setup needs a default StorageClass for its initial 1 GiB, 30-day history volume (increase it for larger clusters); the kube identity needs permission to list Services and proxy requests to the cost provider Service.
- **Helm view empty**: releases are read from the cluster's Helm release Secrets, so your kube identity needs permission to list Secrets.
- **Can't install charts**: the desktop app uses its bundled `helm`; the Docker image and source builds use `helm` from your `PATH` (run `npm run fetch:helm` to get the bundled one locally). Either way it needs to reach the cluster. Chart search works without it.
- **Terminal won't open**: the target container needs a shell; distroless images won't work.
- **Costs load slowly or show no idle cost**: idle cost is fetched best-effort; on a large or busy OpenCost it's skipped so allocations still load quickly.
- **App doesn't update itself**: self-update needs a released, signed build running from Applications; local builds show a link to the Releases page instead.
- **"All namespaces" is slow the first time**: it fetches every namespace (cached afterward); pick one for faster loads.
