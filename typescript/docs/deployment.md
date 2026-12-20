# Deployment

How to run GeoHarness for other people: one process serves the API and the web app, this installation's own GeoNodes
run next to it, and everything that is yours to decide is an environment variable.

## Build and start

```sh
npm ci
# the Python environment of the GeoNodes: README → Setup
npm run check          # typecheck, the TypeScript tests, the operators' self-test
npm run build          # the web app, into dist/
npm start              # the API (serving dist/) and this installation's GeoNodes
```

`npm start` watches nothing and rebuilds nothing. It starts the GeoNodes (registry, compute, data) and starts them
again if they stop (five times in ten minutes at most, then it exits with an error so that a supervisor can take
over). `GH_NO_NODES=1` leaves them out when they run elsewhere. Peers such as GGPG or GeoKG are separate programs.

The first account registered on a new store becomes the administrator. Register it before the address is public.

Put a reverse proxy with TLS in front (nginx, Caddy): the session cookie is marked `Secure` when the request came by
HTTPS, and the proxy must pass `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `API_HOST`, `API_PORT` | `127.0.0.1`, `8787` | Where the API listens. Keep it on the loopback address behind a proxy. |
| `GH_WEB_DIR` | `dist` under `npm start` | The built web app the API serves. Unset: the API serves no pages. |
| `GH_PUBLIC_URL` | `http://127.0.0.1:8787` | The address others reach this installation at (given to nodes and in links). |
| `GH_ALLOWED_ORIGINS` | none | Other origins allowed to make changes, comma-separated. Requests that change something must come from the site itself or one of these. |
| `GH_TRUST_PROXY` | on | `0`: ignore `X-Forwarded-For` (when no proxy is in front; otherwise anybody can claim an address). |
| `GH_CSP` | a strict policy | The content security policy of the pages; `off` to send none. |
| `GH_MAX_BODY_MB` | `4` | Largest JSON request body. Uploads have their own limit per plan. |
| `GH_REGISTRATION` | `open` | Who may register until an administrator sets it in the app: `open`, `invite`, `closed`. |
| `GH_DEFAULT_PLAN` | `free` | The plan of a new account: `free`, `pro`, `team`. |
| `GH_MAX_SIGNUPS_PER_IP` | `10` | New accounts one address may create in 15 minutes. Raise it for a workshop behind one address, or to run the scenario scripts one after another (each creates a few accounts). |
| `GH_REGISTRY_KEY` | new per start | The key the registry accepts writes with. Set it to keep it across restarts. |
| `GH_STORE_FILE` | `data/store.json` | The store: accounts, sessions, projects, tasks, runs, settings. |
| `GH_SECRETS_DIR` | `~/.config/geoharness` | Model keys and node keys, mode 0600. Never in the store, never in a backup. |
| `GH_UPLOAD_DIR`, `GH_WORKSPACE_DIR`, `GH_PUBLISHED_DIR`, `GH_MERGES_DIR` | under `data/` | Uploaded files, cloud workspaces, published results, merged reports. |
| `GH_BACKUP_HOURS`, `GH_BACKUP_KEEP`, `GH_BACKUP_DIR` | `24`, `14`, next to the store | Backups of the store (below). `GH_BACKUP_HOURS=0` turns the schedule off. |
| `GH_PEERS` | none | Peer nodes that publish a catalogue: `id=url,id=url`. More can be added in *Settings → GeoNodes*. |
| `GH_NODE_NET` | `open` | Which addresses a community GeoNode may register. `open`: anything but link-local and metadata addresses and the API's own port (right for a lab or a closed network). `public`: public addresses only, no loopback or private ranges (set this on the public internet). Nodes that cannot be reached work through the relay either way. |
| `GH_NODE_ALLOW` | none | Hosts or networks exempt from `GH_NODE_NET`, comma-separated (`10.20.0.0/16,lab.example.org`). |
| `GH_RELAY_MAX_MB` | `512` | Largest file a node behind the relay may send or receive. |
| `GH_COMMUNITY_MAX_CARDS` | `500` | Most cards one community node may offer. |
| `GH_RUN_PARALLEL`, `GH_JOB_PARALLEL` | `6`, `3` | Steps of one run at once; background jobs at once. |
| `GH_CACHE_TTL_H` | `72` | How long a step's result is reused for the same inputs. |

`.env.example` in the repository lists the same with comments. The server does not read `.env` by itself: export
the variables in the service unit, or start with `node --env-file=.env scripts/start.mjs`.

## What to keep, and backups

| What | Where | In the backup |
|---|---|---|
| Accounts, sessions, projects, tasks, plans, runs, settings | the store (`data/store.json`) | yes |
| Results of runs (rasters, tables) | `data/runs/` | no: reproducible from the run's plan; copy the folder if you want them kept |
| Uploaded files, workspaces, published results | `data/uploads/`, `data/workspaces/`, `data/published/` | no: back these folders up with your own tools |
| Keys (models, nodes) | `~/.config/geoharness/` (`GH_SECRETS_DIR`) | no, on purpose |

The store is copied next to itself once a day (`store-backup-<UTC time>.json`), the newest fourteen are kept, and
*Administration → System* shows them and makes one on request. A backup holds password hashes and sessions: keep it
as private as the store.

To restore: stop the server, copy a backup over the store file, start again.

```sh
cp data/store-backup-20261219T030000Z.json data/store.json
```

A store that cannot be read at start is never overwritten: it is moved aside (`store.json.unreadable-<time>`) and
the server says so.

## Community GeoNodes

Anybody with an account can register a GeoNode of their own (*Account → Contributions → My GeoNodes*); an
administrator admits it (*Administration → GeoNode admission*) before its cards are public. What an administrator
should know:

- A node is called only at the address it registered, and `GH_NODE_NET` decides which addresses are acceptable. On
  the public internet set `GH_NODE_NET=public`: a node cannot then point the hub at an address inside your network.
- A node behind a router needs no open port: it works through the relay (`kit.py serve --relay`), and files up to
  `GH_RELAY_MAX_MB` pass through the hub.
- Data stays under its owner's policy (`open`, `ask`, `stay`), enforced by the node itself. A step on `stay` data
  runs on the owner's node and only figures per zone leave it.
- A step computed on a third party's node is recorded as such in the run's evidence (which node, which operator
  library version). The hub checks the output's contract and plausibility; it does not recompute the result.
  Treat such a step as that provider's statement, as the report does.

## Before opening to others

- `npm run check` passes, and `node scripts/community-scenario.mjs --api … --admin …` passes against the installation.
- The administrator account exists; registration is `invite` or `closed` unless you mean it to be open.
- TLS at the proxy; `GH_PUBLIC_URL` set (with `https:` the session cookie is always `Secure`); `GH_NODE_NET=public`; `API_HOST` on the loopback address.
- Backups appear under *Administration → System*; the data folders are in your own backup.
- A licence for the code is your decision: the repository has no `LICENSE` file yet.
