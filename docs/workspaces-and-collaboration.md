# Workspaces, reports, publishing and collaboration

This note covers what happens after a task or project is created:

- where its files live (cloud or your own computer);
- how local, platform and third-party data meet in one run;
- how the report credits each node and cites each source;
- how a result becomes a GeoCard;
- how several people split, claim, run and merge one task.

**Status.** Everything below is implemented and was exercised on a test instance, unless it is marked *design only*. The last section lists what is not built.

## 1. Where work is kept

A project has a **workspace** in one of three forms. Choose it when you create the project, or later under *Project & team → Workspaces*.

| Kind | Where the files are | Who sees its data | Counts against |
|---|---|---|---|
| **Cloud** | On the GeoHarness server: `GH_WORKSPACE_DIR/<ws>/` (default `data/workspaces/`) | Project members, through the usual card visibility | The project owner's plan: storage, cloud workspaces |
| **My computer** (local) | A folder on your computer, served by a small GeoNode that connects itself to GeoHarness | You only | Your plan: local workspaces only, no storage |
| None | Only GeoHarness's run store | Project members | Run quotas only |

A project can have several workspaces. One of them is the **main** workspace. Run results are copied:

- into the main workspace, if it is a cloud workspace or the runner's own computer;
- into the runner's own local workspaces in the project.

A local folder never receives another member's runs.

Both kinds use the same folder layout, called `geoharness.workspace/1` (GeoNexus-SDK node factory):

```
workspace.json            id, project, node id, per-file notes (concept, licence, provider, source, version); no secrets
data/                     GeoJSON and CSV files (cloud: uploads land here)
node/inventory.json       node-inventory/1.0, built by geonexus.node_factory.scan_files
node/readiness-gaps.json  what a reviewer would still need before this data could be published
node/README.md
cards/                    GeoCard JSON (1.1 with SDK 1.2.0) of results you published
tasks/<task>/             task.json, plan.json, runs/<run>/{manifest.json, report.md, result.geojson}
reports/<board-task>/     merged versions of shared tasks: v<n>.geojson, v<n>.md
.geonexus/                (local only) node.key, geoharness.json: mode 0600, git-ignored
```

The SDK accepts the generated `node/inventory.json` as it is: `Inventory.model_validate_json` passes on both cloud and local folders.

### Plans: free and paid

There is no payment integration. An administrator sets each user's plan under *Project & team → All projects → Users & site roles*. Admin accounts start on Team, and everyone else on `GH_DEFAULT_PLAN` (default `free`). Each user sees their usage and the plan comparison under *Project & team → Workspaces* (`GET /api/me/usage`).

| Limit | Free | Pro (per user) | Team (per organisation) | Enforced at |
|---|---|---|---|---|
| Cloud storage | 1 GB | 20 GB | 100 GB | upload (HTTP 507) and run start |
| Cloud workspaces | 2 | 20 | 100 | workspace creation |
| Local workspaces | 2 | 10 | 50 | workspace creation |
| Runs per 24 h | 50 | 500 | 3,000 | run and job start (HTTP 429) |
| Jobs at once | 1 | 3 | 8 | job start (HTTP 429) |
| Parts run in parallel within a job | 2 | 4 | 8 | job scheduler |
| Largest upload | 30 MB | 200 MB | 500 MB | upload |
| Members per project | 3 | 10 | 100 | adding a member |
| Results kept | 30 days | 1 year | until deleted | *shown only; nothing is deleted yet* |

Storage counts:

- the user's cloud workspace folders;
- the run folders of projects they own;
- their uploads.

Local folders don't count. Compute is shared: every plan runs on the platform's own nodes (`gh-data-01`, `gh-compute-01`) and on peers. The plan limits how much is used and how parallel it runs; there are no per-user machines (see §7).

### Local workspace: the connector

```
python geonode/local.py serve ~/GeoHarness/flood-study \
  --geoharness http://<geoharness-host>:8787 --workspace ws_… --token ghw_…
```

GeoHarness shows this command, including the token, **once**, when you add a "My computer" workspace. *New connect command* issues a new token and revokes the old one.

What happens when you run it:

1. It creates the folder if needed and copies the token into `.geonexus/geoharness.json` (mode 0600). After that, `serve <folder>` is enough.
2. It scans `data/` with the SDK, writes `node/`, and starts an SDK `FactoryNode`. The node's id is `local-<workspace>` and it listens on port 8871 by default (`--port`). The node also carries the platform's operators (`geonode/skills.py`), so steps that read your files can run on your computer (§2). This needs numpy, rasterio, shapely and pyproj; without them, or with `--no-compute`, the node serves files only.
3. Every skill on that node needs a per-workspace key. The key is stored only in `.geonexus/node.key` and, on the server, in `$GH_SECRETS_DIR/workspace-node-keys.json` (mode 0600).
4. It calls `POST /api/workspaces/:id/connect` with its address. GeoHarness then:
   - probes `/health`;
   - reads `geo.describe` with the key;
   - asks the node to describe its files (`ws.profile`: counts, extent, columns). The description is computed on your computer; the files are not read out to list them;
   - turns each file into a **private card** whose id is `gc:data/ws.<ws>.<file>`. Points come from GeoJSON, or from CSV files that have lon/lat columns.
5. It sends a heartbeat every 20 s. If the files changed, the inventory revision goes up and GeoHarness reloads the cards. The heartbeat reply lists results waiting to be copied; the connector fetches each one and writes it only under `tasks/`, `reports/` or `cards/`.
6. If no heartbeat arrives for 90 s, the node is marked offline, and its cards are unavailable to the planner and executor until it comes back.

GeoHarness has to know what each file means. It reads the concept from `workspace.json` notes or the inventory's `knowledge_refs`. If neither has one, it suggests a GeoKG concept from the file and column names, and you confirm or change it in the workspace table (*What it holds*). A file with no concept stays *not usable yet*.

**Rust status (2026-12-20).** The Rust server loads the folder's `geo.describe`/`ws.profile` inventory into private cards, reads files through the connector's resource tool, persists the per-workspace node key in `$GH_SECRETS_DIR/workspace-node-keys.json` (0600) and restores the node at startup. The real movement scenario passes 32/32 (`docs/evidence/movement-scenario-2026-12-20-phase8.json`); remaining edge cases are in `docs/DELIVERY.md` §5.

**Network.** GeoHarness calls the local node directly ("push mode"), so the computer must be reachable from the GeoHarness host, for example on the same LAN or over Tailscale. The connector reports its address itself; set `GH_LOCAL_HOST` or `GH_LOCAL_ENDPOINT` to override it. *Design only:* a pull/relay mode for computers behind NAT, where the connector holds a long poll and GeoHarness queues read requests on it.

### Privacy of local data

The guarantees are enforced in code and covered by tests:

- **Cards.** A workspace card carries `extensions.workspace.owner`. It is visible only to that user: other project members, reviewers and admins don't see it in the marketplace, search, chat or planning (`canSee`, `visibleCards`), and it never enters the shared GeoKG.
- **Node.** A local node is never added to the registry or the GeoNodes list. Its key is held in memory and in the 0600 secrets file only.
- **Runs.** The executor refuses any step that reads another user's workspace card. The run fails with the check `private-data`, before any request goes to the node.
- **Workspace details.** Other members see only that a workspace exists, plus its kind, owner and online state. They don't see the folder path, the file list or the token hint.
- **Movement.** A file stays on your computer unless you say otherwise (§2). A step that reads it runs on your node; the evidence says `read in place on local-…; the file did not leave this computer`, with the file's sha256. Your node refuses to hand out a file that stays, whoever asks with its key.
- **Reads.** A file you allow to be copied is read through your node, and the read is logged in the run's evidence with the file's sha256. If the file changes between runs, the run notes the change.

## 2. One task, many sources, and what may move

A plan can mix three kinds of data and computation:

- your workspace files (local or cloud);
- the platform's official nodes;
- third-party peers such as GGPG, nino and OGE.

GeoHarness coordinates them in a hub-and-spoke pattern. Nodes don't call each other: GeoHarness reads data from the node that holds it, passes it to the node that computes, and fetches the results back. So a step whose data and operator are on different nodes moves data. Movement control (`server/movement.ts`) decides whether it may, and otherwise moves the computation instead. This follows the GeoNexus-SDK's CAFE model (compute-to-data pushdown): the operator goes to the node that holds the data, and only aggregated results come back.

### Movement policy

Every data card has one of three policies. Its owner sets it; an administrator sets it for platform and peer data.

| Policy | Meaning | Default for |
|---|---|---|
| **Stays** (`stay`) | The data never leaves its node. | files in a local workspace |
| **Ask me first** (`ask`) | It leaves only with its owner's recorded approval. | — |
| **May be copied** (`open`) | It is copied to whichever node a step runs on. | everything else |

Set it per file under *Project & team → Workspaces* (column *May it leave?*), or on a data card's page.

Nodes belong to **domains**: the platform (GeoHarness and its own nodes), each third-party peer, and each person's computer. A move inside one domain is not controlled. A move across domains is.

### Where a step runs

Before a run starts, GeoHarness places every step:

1. A step with no restricted input runs on its operator's node, as before.
2. A step that reads restricted data runs **on the node that holds that data**, when that node has the operator. Local workspace nodes carry the platform's operators. The step's open inputs are sent to that node; the restricted file is read there and is in no transfer.
3. If no node can run the step without restricted data crossing a domain:
   - data that **stays** blocks the run. Nothing is moved and nothing runs;
   - data that **asks first** needs an approval from its owner. With one, the move happens and the evidence names the approval.

An approved move is not used when the step can run where the data is.

### What comes back

The output of a step that read restricted data may leave its node in two cases:

- the operator **summarises the restricted input per zone**: it has a `zones` input, and the restricted data is not on it (counts, sums, means, shares, densities per district);
- it is the plain-language uncertainty note.

Any other output is the data in another shape (reprojected, buffered, selected, or drawn as a feature map). It inherits the policy and is **kept on the node**: GeoHarness holds a one-line summary, with no preview and no download. A later step that needs it runs on that node too. If the kept output is the final result and the data asks first, its owner can approve bringing it back.

### Approvals

An approval says: *this data may go to that node*. It is given for one run, for every run of a project, or until revoked. The workbench asks before a run that needs one (*Allow for this run / in this project / always*). Runs started from a batch or the team board don't prompt: they fail with the same explanation, and nothing moves. Each approval is listed under *Project & team → Workspaces → Approved moves*, with its uses, and can be revoked there. Only the data's owner can approve. An approval cannot override *Stays*.

### Enforcement on the node

The local node applies the same rules itself (`geonode/inplace.py`), whatever GeoHarness asks for:

- it refuses the read skill of a file that stays;
- it strips the preview from a kept output, and its `/artifact` route serves result files from its own output folder only, never a kept one;
- it releases a kept output only when every file behind it asks first and the call says the owner approved.

GeoHarness tells the node each file's policy with the heartbeat reply, so a change reaches the node within 20 s. A file the node has not been told about stays.

For third-party peers, GeoHarness does not fetch restricted data or outputs and discards inline previews. What the peer itself would hand out is the peer's own business.

## 2a. Temporary GeoNodes

Two kinds of node can take part in a project's tasks for a limited time. Neither is registered, and neither needs an administrator.

### A guest GeoNode (any node that speaks GeoMCP)

A project editor opens *Project & team → Workspaces → Guest GeoNodes → Add a GeoNode*, gives the node's address and key, and presses *Check the protocol*. GeoHarness asks the node four things (`server/guests.ts`):

| Check | What the node must do |
|---|---|
| Health | `GET /health` answers JSON with `status: "ok"` |
| JSON-RPC 2.0 | `POST /geomcp` answers `geo.describe` with its skills, and refuses an unknown method with an error object |
| Identity | it has an id of its own: not a platform node's, a peer's, or somebody's computer |
| Catalogue | its skill `catalog.cards` returns GeoHarness GeoCards, each bound to the node itself (`geomcp://<node>/…`) |

A node that passes is admitted for 1 hour, 8 hours, 24 hours or 7 days. For that time:

- its cards (data and operators) are in **this project's** catalogue only. Members see and plan with them; nobody else does, and a run in another project that names them is refused;
- the executor calls it like any node, and the report credits it;
- movement control treats it as another party's node. Its data may be copied unless whoever added it sets another policy on the card.

When the time is up, or when the person who added it (or the project owner, or an admin) removes it, its cards leave the catalogue and plans that use them stop running. The stay can be made longer. A node can be a guest of one project at a time. After a server restart, guests still within their stay come back with their cards. The node's key is kept in the secrets folder (`guest-node-keys.json`, 0600), never in the store.

`geonode/guest.py` makes a guest node from a folder of GeoJSON files (or CSV with longitude/latitude):

```
python geonode/guest.py serve <folder> --id field-laptop --hold clinics.geojson=facility.hospital
```

It creates its own key on first start (`<folder>/.geonexus/guest.key`), serves each file through `layer.get` clipped to the request area, and offers no operators. A guest's data is not private: the project it joins may read it. Use a local workspace for files that must stay on the computer.

### A member's own computer

A local workspace is private to its owner. Its owner can let it **take part in the project's tasks** for 1 hour to 7 days (*Workspaces → My computer → Take part in this project's tasks*). While it does:

- the project's members see its usable files as data cards (what each holds and how it may move), not the folder, the paths or the other files;
- members' runs may use those cards. Each file keeps its movement policy: a file that stays is computed on the owner's computer for the other member too, and only figures per zone come back; a file that asks first still needs its owner's approval.

When the time is up, or the owner ends it, the files are private again and other members' runs are refused as before.

## 3. The report

`GET /api/runs/:id/report?format=html|md|json&lang=en|zh-CN` produces the report. In the workbench, use *Report* on the results bar. The same content is written as `report.md` into the workspaces. A board task's merged report is at `GET /api/board/:id/report`. The report contains:

- **Question**: area, period, and the result summary with the top and bottom zones.
- **Contributions**: one row per node, with its kind (platform, third party, your local workspace, GeoHarness), steps, cards read, cached reuses, compute seconds, bytes received, owner/organisation and **share**. Share is the fraction of compute time, or of steps when everything took less than a second. Merged reports add the **people** who claimed and ran each part.
- **Between nodes**: one row per move, with the data's policy and why the move was allowed (open data, same operator, the owner's approval, or figures per zone made from data that stayed). Below the table: the data that **did not move** and the node the operator ran on instead, and the outputs **kept on their node**.
- **Method**: one row per step, each with numbered citations.
- **References**: every card used, with provider, licence, node, version and the DOI or report links from `verifiable.reports` and peer `data_papers`. Private workspace data is cited as "your local workspace (private)" without exposing the file.
- **Caveats** (coverage warnings, partial reads, changed files) and **assumptions**.
- **Reproducibility**: the plan and card versions, the manifest link and the app version.

## 4. Publishing a result as a GeoCard

In the workbench, use *Publish as data* on a succeeded run. This calls `POST /api/runs/:id/publish-result` with a name, a description and a licence chosen from CC-BY-4.0, CC-BY-SA-4.0, CC0-1.0, ODbL-1.0, CC-BY-NC-4.0 or proprietary. GeoHarness then:

1. writes the result layer to `GH_PUBLISHED_DIR`;
2. creates a data card `gc:data/result.<name>-<run>` that records:
   - provenance: the input cards with versions, the steps with their nodes, and links to the report and manifest;
   - the report itself;
3. warns when an input's licence is restrictive (for example ODbL share-alike, or a licence that isn't open), or when an input is private workspace data;
4. submits the card for review. It becomes public only after a reviewer other than the author approves it;
5. copies the SDK form (`cards/<id>.geocard.json`) into the author's workspaces.

`GET /api/cards/:id/geocard` returns the card as a **GeoNexus-SDK GeoCard** (version rules below): `knowledge_refs`, spatial and temporal extent, outputs, access, licence, `compliance.sensitivity`, provenance lineage, and a `citation` (identifiers, edition, dates, responsible parties, references). Node contributions go under `extensions["x-geoharness"]`.

### GeoCard versions

GeoHarness and the GeoNexus-SDK are released separately, so the card version is negotiated and pinned, never taken from whatever SDK happens to be installed or checked out (`server/sdk/cardversion.ts`).

- **Written at home as the version the installed SDK knows.** With GeoNexus-SDK 1.2.0 installed that is **GeoCard 1.1**: the ISO 19115 blocks (`citation`, `metadata`, `topic_categories`, `size`), what each port and band means (`inputs[].semantics`, `outputs[].semantics`, `bands[].semantics`: GeoKG concept, unit, CRS), the best resolution in metres and the vertical extent (`spatial.vertical`). The version is read from the Python environment's package metadata, so with an older SDK installed cards are written as 1.0 again without any change here (`GH_GEOCARD_VERSION` forces one).
- **GeoCard 1.0 for older readers.** A registry or node that says what it accepts gets the highest version both sides know: `geocard_versions: ["1.0", "1.1"]` (or `geocard.versions`) in its `/health`, or its `sdk_version` (1.2.0 and later read 1.1). A remote receiver that says nothing gets 1.0, which every 1.x reader accepts; a service on this machine runs the installed SDK. `GET /api/cards/:id/geocard?version=1.0` asks by hand. In a 1.0 card the optional 1.1 blocks stay (the 1.0 schema lets them through); the members 1.0 refuses inside older objects (a port's `format` and `semantics`, band `semantics`/`scale`/`offset`/`wavelength`, `spatial.vertical`) are kept under `extensions["x-geoharness"]`, so nothing is lost.
- **ISO 19115.** `GET /api/cards/:id/iso19115` returns the card as an ISO 19115-3 `mdb:MD_Metadata` XML record, made by the SDK's own crosswalk (`geonexus.geocard.iso19115`).
- **Read tolerantly.** Any GeoCard 1.x (and 0.1) is read and members this platform does not know are ignored; another major version is refused with a message, not guessed at.
- **What GeoHarness says about itself:** `GET /api/health` → `geocard: { versions, writes, fallback, reads, sdk_baseline, sdk_installed }`.
- **Pinned schemas.** `server/sdk/geocard-1.0.schema.json` (SDK tag v1.1.4) and `geocard-1.1.schema.json` (SDK release 1.2.0). A unit test validates each written version against its own schema, loads both with the installed SDK and runs the 1.1 card through the ISO crosswalk. Supporting a new version is a deliberate change: add its schema, add it to `CARD_VERSIONS`, teach `asVersion` what it adds, run the tests.

## 5. Collaboration

### Modes

| | One task | Many tasks |
|---|---|---|
| **One user** | Workbench: ask, plan, run. Results go to your workspaces. | Several conversations and projects. Jobs run several tasks or parts in parallel up to your plan's limit, and *Runs & acceptance* lists them all. |
| **Many users** | *Project & team → Team tasks*: split one task into parts; each member claims and runs parts; the coordinator merges them. | Many team tasks per project. Filter *Mine*; a task can wait on other tasks (`dependsOn`). |

Project roles still apply. Owners and editors run, claim and accept tasks; viewers read. Only the project owner or the task's creator can assign a part to someone else.

### Team tasks (*Project & team → Team tasks*, `/api/board`)

*Project & team* is one page per project, with five tabs: **Team tasks**, **Members**, **Workspaces** (with the plan's usage), **Settings** (name, description, the project's LLM and quota, leave or delete) and **All projects** (switch, create; admins also manage users and plans here). The workbench is where one person works on a question; *Project & team* is where the team shares and finishes it. The top bar's project menu opens it too, and the sidebar counts the tasks and parts assigned to you that are not done.

Each team task shows where it stands as six steps, **Plan → Split (optional) → Claim & run → Accept → Merge → Report**, with counts (e.g. *Claim & run 2/3*) and one line saying what to do next. A task run as one piece skips the split, and merging is optional for it.


- **Create.** In the workbench, use *Share with team* on a result: the question and its plan become a team task. Under *Team tasks*, a task can also start from a title alone. A task opened in the workbench (*Open in workbench*) is named above the chat, with a link back to it.
- **Split** (`POST /board/:id/split`). Each split makes one part per value. Every part holds the plan with that value applied and has its own plan versions. The options are:
  - **year**, e.g. `2019-2023`;
  - **place**, using gazetteer keys, each with its own area;
  - **parameter**, e.g. `s2.threshold` = 0.2, 0.3, 0.4;
  - **by hand**, one line per part (the only option when the task has no plan yet).
- **Claim / release / assign.** A claimed part is that member's to run. *Run open parts* runs only the parts nobody claimed plus your own.
- **Nodes: coordinator (master) and workers (slaves).**
  - The root task has a **coordinator**: GeoHarness itself, a cloud workspace, or the owner's local workspace. It keeps the merged versions and reports, which are copied to `reports/<task>/` there.
  - Each part can name its **worker nodes**: platform nodes, peers, a cloud workspace, or your own local node. Another member's computer is never offered.
  - A run is refused if its plan uses a node outside the workers ("may run on … only"). Change the plan or the workers. Workers constrain the plan; they don't re-plan it.
- **Run** (`POST /board/:id/run`). Starts a job, with one item per part. Progress per part and per task comes from job events, shown as progress bars and status: open → claimed → running → to accept → done.
- **Communication.**
  - People write in each task's thread.
  - GeoHarness posts there too: claims, splits, run starts and finishes (steps OK and on which node), acceptances, merges, plan versions, and a local node going offline or coming back while a task uses it.
  - Nodes don't message each other; GeoHarness relays all data between them (§2).
- **Accept.** An editor accepts a finished run for a part, marking it done. Accepting is a check by a person; it isn't automatic. Parts that waited on it (`dependsOn`, API only) become open.
- **Merge** (`POST /board/:id/merge`, accepted runs or the latest). Each merge is a new numbered version with a diff against the previous one ("n changed"). There are two modes:
  - **series**: year or parameter splits become one layer with a value per period or parameter;
  - **union**: place or manual splits are joined by zone. If two parts give a zone different values, the merge lists the **conflict**, and the coordinator picks which value to keep.
  Each version can be shown in the workbench and has its own report, which credits every node and person across all parts.
- **Plan versions** (`POST /board/:id/plan`). Open a shared task in the workbench (*Open in workbench*), change its plan, and *Save plan to the team task*. GeoHarness merges your changes with any saved meanwhile, using a three-way merge on step ids:
  - a change made on one side only is taken;
  - a step changed on both sides keeps the team task's version and is reported as a conflict.

## 6. API

| Method | Path | |
|---|---|---|
| GET | `/api/me/usage` | plan, limits, usage |
| PUT | `/api/users/:id/plan` | admin: set a user's plan |
| GET/POST | `/api/projects/:id/workspaces` | list / add (`{kind: cloud\|local, name}`); local returns the connect command once |
| POST | `/api/workspaces/:id/token` | new connect token (old one revoked) |
| POST | `/api/workspaces/:id/main` | make main |
| PUT | `/api/workspaces/:id/concepts` | set what a file holds (GeoKG concept) |
| PUT | `/api/workspaces/:id/movement` | set a file's movement policy (`{resource, policy: stay\|ask\|open}`) |
| PUT | `/api/workspaces/:id/lend` | the owner lets the computer take part in the project (`{hours: 0\|1\|8\|24\|168}`; 0 ends it) |
| GET | `/api/guests` | guest nodes of the current project |
| POST | `/api/guests/check` | does the node at `{endpoint, key?}` keep the protocol? Nothing is admitted |
| POST | `/api/guests` | admit `{endpoint, key?, hours}` to the current project (editor) |
| PUT / DELETE | `/api/guests/:id` | make the stay longer (`{hours}`) / send the node away |
| PUT | `/api/cards/:id/movement` | set a data card's policy (its owner; an admin for platform and peer data) |
| POST | `/api/movement/check` | where each step of `{plan, task}` would run, what would move, what needs approval; nothing runs |
| GET/POST | `/api/movement/grants` | your approvals / approve `{cardId, to, scope: once\|project\|always}` |
| DELETE | `/api/movement/grants/:id` | revoke an approval |
| DELETE | `/api/workspaces/:id` | remove; a cloud folder is set aside, a local folder is untouched |
| POST | `/api/workspaces/:id/connect`, `/heartbeat`; GET `/file?path=` | connector only (Bearer token) |
| GET | `/api/runs/:id/report?format=&lang=` | report |
| POST | `/api/runs/:id/publish-result` | publish a result as a data card (review) |
| GET | `/api/cards/:id/geocard` | SDK GeoCard; 1.1 with SDK 1.2.0, `?version=1.0` on request |
| GET | `/api/cards/:id/iso19115` | The card as an ISO 19115-3 XML record |
| GET/POST | `/api/board` | tasks, events, members, node choices / create |
| GET/PATCH | `/api/board/:id` | detail with plan and task / title, brief, status, dependsOn |
| POST | `/api/board/:id/{claim,split,nodes,run,accept,plan,merge,messages}` | |
| GET | `/api/board/:id/merges/:v`, `/api/board/:id/report` | merged layer, merged report |

## 7. Not built (design only)

- **Payments.** Plans are set by an admin, and prices are labels.
- **Retention.** Nothing is deleted when the retention period ends. Pruning old runs per plan would run in a daily sweep.
- **Dedicated compute per user or team.** For example, a per-team compute node registered as a worker. Today all plans share the platform nodes, with limits.
- **Pull/relay mode** for local nodes that GeoHarness cannot reach (NAT).
- **Data moving directly between nodes.** GeoHarness relays all data, so open data sent to a private node passes through the server.
- **Movement limits on who may see a result.** Movement control is about nodes. A per-zone result made from a member's private file is visible to the project like any run.
- **Policies by licence.** A card's policy is not derived from its licence; an owner or admin sets it.
- **Guests for one task only.** A guest joins a project for a time, not a single task or chat.
- **Guest concepts.** A guest's cards must use concepts the GeoKG already knows; a guest cannot add concepts.
- **Address limits for guests.** Any project editor can make the server call an address they give. The answer is shown only as check results, but deployments open to untrusted users should restrict which addresses may be given.
- **Operators of peers on a local node.** A local node carries the platform's operators only. A step whose operator belongs to a peer (GGPG, OGE) and reads a file that stays is blocked.
- **Dependencies in the UI.** They are API only (`dependsOn`).
- **Real-time push to the browser.** The board page polls every 4 s; events are already on a server-side bus.

## Temporary-nodes scenario (end-to-end test)

`scripts/guest-scenario.mjs` plays both kinds of temporary node through the public API with a real guest node and a real local connector, and checks 31 things. The run of 2026-12-10 is kept in `docs/scenarios/temporary-geonodes-2026-12-10.json`.

```
node scripts/guest-scenario.mjs --api http://127.0.0.1:8787
```

It covers: the protocol check with and without the key; an address that is not a GeoNode; admission for an hour; visibility inside and outside the project; a member's run that reads the guest's file; a private file that another member can use only while its owner's computer takes part (computed in place); and the guest leaving.

## Movement scenario (end-to-end test)

`scripts/movement-scenario.mjs` plays movement control through the public API with a real local node, and checks 32 things. Nothing is mocked. The Rust run of 2026-12-20 passes 32/32 (`docs/evidence/movement-scenario-2026-12-20-phase8.json`); the earlier TypeScript run of 2026-12-10 is kept in `docs/scenarios/movement-control-2026-12-10.json`.

```
node scripts/movement-scenario.mjs --api http://127.0.0.1:8787
```

| Stage | What happens | What is checked |
|---|---|---|
| Stays, node cannot compute | the connector runs with `--no-compute` | the check and the run are refused before anything moves; the file is not read; an approval is refused |
| Ask me first | the owner approves one run | the run is refused without the approval; with it, the count runs on `gh-compute-01`, the evidence names the approval, and the approval is spent |
| Stays, node computes | the connector is restarted with the operators | the count runs on the person's computer; the file is in no move; only counts per district come back; the report lists each move and what did not move |
| The file as a result | a feature map of the private file | the output is kept on the node (no map, no file); with *ask me first* and an approval it is shown |
| The node on its own | direct calls with the node's key | a raw read of a file that stays is refused; a kept output is not served, even when a release is asked for |

## Collaboration scenario (end-to-end test)

`scripts/collab-scenario.mjs` plays one complex task through the public API with three people and five nodes, and
checks 42 things on the way. Nothing is mocked. A record of each run is written as JSON (`--out`, default
`data/scenarios/`); the run of 2026-12-10 is kept in `docs/scenarios/collab-health-access-2026-12-10.json`.

```
node scripts/collab-scenario.mjs --api http://127.0.0.1:8787 [--restart-cmd '<command that restarts the API>'] [--invite <user>]
```

**The task:** hospitals per 100,000 people by district in Nairobi, Kampala, Kigali and central Wuhan, then mean slope
by district for Nairobi once its part is accepted.

| Stage | What happens | What is checked |
|---|---|---|
| People | a lead (owner), an analyst and a field analyst (editors) in one project; an outsider | the outsider cannot read the board |
| Local data | the field analyst connects a folder on their computer as a node and marks one file as hospitals | the file is a card only they see; the lead and the analyst see neither the card nor the node |
| Decomposition | a team task with one part per city (each its own TaskSpec and plan); a task that waits for the Nairobi part; a task split by a parameter value | parts' data and operators are on different nodes; the waiting task is blocked |
| Coordination | parts claimed and assigned; coordinator and workers set per part | six refusals: taking a claimed part, assigning as an editor, running someone's part, running a blocked task, using a member's computer, running outside the part's workers |
| Plan versions | lead and field analyst edit the Kigali plan from the same version | both edits land in the head (three-way merge); a third edit of the same step is a conflict and the head is kept |
| Running | each person runs their own parts; the analyst's two parts run as one job | every part succeeds; Kigali reads the private file from the member's node; Wuhan reads `gh-data-01` and `ggpg` and computes on `gh-compute-01`; slope runs its operator on `ggpg` and the rest on `gh-compute-01` |
| Acceptance | each owner accepts their run | the waiting task opens when Nairobi is accepted |
| Merge | four parts → one result (30 zones); the sweep → a series | progress reads 100 %, 4/4; the thread holds every claim, node choice, run and acceptance |
| Persistence | the API is restarted | board, parts, plan versions, merges, thread and runs read back the same; the member's folder holds task, plan, manifest, report and result of their run |

Nodes taking part: GeoHarness (coordinator), `ggpg` (global data, WhiteboxTools slope), `gh-data-01` (regional
layers for Wuhan), `gh-compute-01` (counting, zonal statistics, ratio, maps), and the member's local workspace node.
