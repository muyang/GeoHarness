# GeoHarness

GeoHarness is a decentralized platform for collaborating on geospatial data and models. It is built on GeoNexus-SDK 1.2.0 (github.com/muyang/GeoNexus-SDK) and follows `GeoHarness-Design-EN.docx`.

## Setup

```bash
npm install
python3.12 -m venv .venv
# GeoNexus-SDK 1.2.0 ships as two distributions built from one tree (geonexus-core + geonexus-sdk); both are pinned to one commit.
SDK=git+https://github.com/muyang/GeoNexus-SDK.git@4f8b760a9afaba6c4f5d7de75397e3c71eef576c
.venv/bin/pip install "geonexus-core[http] @ $SDK#subdirectory=packages/core" "geonexus-sdk[server,geo] @ $SDK" pillow
# WorldPop has no range reads; download the 100 m China file once (688 MB):
curl -L -o data/cache/chn_ppp_2020_constrained.tif \
  https://data.worldpop.org/GIS/Population/Global_2000_2020_Constrained/2020/BSGM/CHN/chn_ppp_2020_constrained.tif
npm run fetch      # OSM, geoBoundaries, WorldPop crop, Sentinel-1 flood layer → data/sources/wuhan/
```

## Run

```bash
npm run dev        # GeoNexus registry :8790 + GeoNodes :8791/:8792 + API :8787 + Vite on http://100.83.183.86:8188
npm test           # validator, planner and (with nodes running) GeoNode integration tests
npm run test:py    # the analysis operators on synthetic scenes with known answers
npm run check      # typecheck + npm test + test:py
npm run build      # the web app into dist/
npm start          # the built app: API and web on one port, with the GeoNodes (docs/deployment.md)
npm run schemas    # export the zod specs to schemas/*.schema.json
npm run bench      # complex-task benchmark against a running API (see below)
```

The first account created in the browser becomes the admin. Admins assign the reviewer role under *Project & team → All projects*.
`HOST`, `PORT`, `API_PORT`, `GH_REGISTRY_URL` and `GH_REGISTRY_KEY` override the defaults.

### Understanding questions: the model first, the platform as context and check

When a provider is configured, every chat message is read by the model first (`server/planner/interpret.ts`), with what a GIS analyst would have in mind:

- **the conversation:** the earlier messages, the task they became, and the countries the last answer selected. "那亚洲呢？" after a ranking of African countries is the same ranking for Asia; "这些国家的人口呢" asks about the countries just selected;
- **the platform's knowledge:** the goal catalogue (fixed templates and open goals), the GeoKG concepts, the data the market and the connected GeoNodes publish and *where it covers* (bus stops: central Wuhan only; World Bank indicators: every country), and the regions and country groups of the gazetteer.

**Not every message is a task.** The model first says what kind of message it is: a **question** ("What are the Belt and Road countries?", 什么是 NDVI？), a **search** ("Is there rainfall data for Kenya?", 有没有公交站点数据) or a **computation** (values per zone, a map, a ranking). Questions and searches are answered at once in the chat, with no TaskSpec and no plan, and the task in progress stays as it is (`server/planner/intent.ts`). The answer is the model's, grounded in the platform's facts: the gazetteer's group members with the list's source and date, the matching GeoKG concepts, the published cards that cover the place, and open sources from the resource directory. The chat lists the cards as links and a group's members (collapsed when long), outlines the place on the map, and offers next questions the platform can compute as one-click chips ("GDP per capita of the Belt and Road Initiative countries"). Without a model, the rules tell the three kinds apart and answer from the same facts; "What is X?" then says how the platform computes X, from the summary of the operator (or data card) that produces it (road density: "kilometres of road per km² of each zone …"). A place name is not a goal: "Belt and Road" is a group of countries, not the roads indicator. Only computations go on to the TaskSpec, and a TaskSpec need not have every part to start: a message that adds what the open task lacked continues it ("population density by district" … "in Nairobi" plans population density by district in Nairobi).

**Errors are explained.** When reading a message, planning or a run fails, the chat says why and what to do next (`server/diagnose.ts`, `POST /api/diagnose`). Known failures have rules: an area spanning more countries than the boundaries can be served for at once, boundaries missing at a level (China has no open prefecture-level layer), an area too large for a live source, timeouts, an unreachable node, a refused key or account, the run quota, data that does not cover the area or period, a contract check that stopped a step, and model provider errors. Each gives the cause, suggestions and buttons the chat can act on: *Group by province instead*, *Draw a box on the map (grid cells as zones)*, *Try again*, *Open GeoNodes & settings*. Any other error goes to the model with its context; without one, the raw error is shown with general advice. A failed run is diagnosed from its failed step. When the model itself fails while reading a message (key rejected, quota, unknown model name, unreachable), the chat says so once, before the answer or task the rules gave instead, with what to fix (`source: 'llm'` rules, never sent back to the model).

**A box on the map instead of boundaries.** *Draw box* above the map turns on drawing: drag a rectangle (Esc cancels). With a task open, the box becomes its area; from a diagnosis or a missing-boundaries card, the zones also become regular **grid cells** (`zone.grid`, from GGPG's *grid-cells* card) and the task is planned and run again. Before any task, the box is the area of the next question. "by grid" or 按网格 in a question asks for grid cells directly.

The model answers with the question restated in full (under *How I read it*, a folded line in the conversation) and structured fields: kind (new, follow-up, view only, clarify, query, retrieval), goal or criteria, area (place, region, group, list of countries, previous area, previous selection), zone level, how many zones to keep, assumptions. **The platform then builds and checks the task:** the restated question goes through the same rules parser the bench checks; goal ids not in the catalogue are dropped; the area must resolve in the gazetteer (a group the gazetteer lacks may take the model's member list, marked as an assumption to check); a year or top-N written in the message wins over the model's reading. What it corrected is listed there too, as *Checked by the platform*. The contract planner and the validator then check the plan as before, so nothing the model says runs unchecked. A clarifying question from the model is shown instead of a plan. Without a provider, or if the model fails, the rules read the message alone (follow-ups, compound questions, keyword goals), and `llmError` says why.

### LLM planner

The **deterministic contract planner** always runs first. A map or a report is always made by a step from the task's own result, never taken from a data card (a published result once stood in for "the map" of every task in its area). It chains backward from the outputs the TaskSpec asks for, through card contracts, to the data that supplies them, so it cannot invent a card. When it cannot produce a valid plan and a provider is configured, an LLM generates the plan. The LLM is told what the contract planner could not find and sees only the cards relevant to the task. The validator's issues go back to it for correction, up to N rounds. *Contract first* can be turned off in the planning settings (`planning.contractFirst`). When nothing can plan the task, the result lists the **gaps**: what was not found among the known resources, data that has it but not for this area, catalogue-only cards, and related concepts that are never substituted. Under *Settings → Foundation model*, an admin configures each provider:

- **API key:** paste it, or set the environment variable in the table below. A pasted key is saved outside the project in `~/.config/geoharness/llm-keys.json` (mode 0600; `GH_SECRETS_DIR` moves it) and overrides the environment variable. The browser only ever sees where a key came from and its last four characters.
- **Base URL:** the provider's public endpoint by default; override it for a proxy, a regional endpoint or a self-hosted gateway. This works for Claude too.
- **Model:** saved per provider. *Test connection* lists the models the key can use and makes one short call.
- **Use for planning:** picks the provider the planner calls.

| Provider | Key variable (fallback) | Endpoint | Default model |
|---|---|---|---|
| Claude (Anthropic) | `ant auth login` or `ANTHROPIC_API_KEY` | Anthropic SDK | `claude-opus-5-5` |
| ChatGPT (OpenAI) | `OPENAI_API_KEY` | `https://api.openai.com/v1` | `gpt-5` |
| Grok (xAI) | `XAI_API_KEY` | `https://api.x.ai/v1` | `grok-4` |
| DeepSeek | `DEEPSEEK_API_KEY` | `https://api.deepseek.com/v1` | `deepseek-chat` |
| Qwen (DashScope) | `DASHSCOPE_API_KEY` | DashScope compatible-mode | `qwen-plus` |
| Kimi (Moonshot) | `MOONSHOT_API_KEY` | `https://api.moonshot.cn/v1` | `kimi-k2-turbo-preview` |
| Gemini | `GEMINI_API_KEY` | Gemini OpenAI-compatible endpoint | `gemini-2.5-pro` |
| Muse | `MUSE_API_KEY` + `MUSE_BASE_URL` | any OpenAI-compatible endpoint | set in settings |

Non-Claude providers use `/chat/completions` in JSON mode. Every reply is validated against the plan schema, with one repair turn. Default model ids are starting points; type any id the provider offers. The settings panel loads the models the endpoint offers (`GET /api/settings/llm/models?provider=`) and warns when the saved model is not among them. Aliyun token-plan endpoints, for example, offer `qwen4-max` and `qwen3.8-max` but not `qwen-max`.

**Per project:** under *Project & team → Settings*, a project owner can choose the project's own provider and model, and save a project key. Keys are stored in `project-llm-keys.json` (0600) next to the server keys and are never returned. Requests made in that project use them; other projects keep the server's. Admins set a daily run quota per project (a sweep counts each run).

**Collaboration scenario:** `node scripts/collab-scenario.mjs --api <url>` plays a multi-user, multi-node team task end to end (42 checks); see `docs/workspaces-and-collaboration.md`.

**Temporary-nodes scenario:** `node scripts/guest-scenario.mjs --api <url>` admits a guest GeoNode over GeoMCP and lets a member's computer take part in a project (31 checks).

**Movement scenario:** `node scripts/movement-scenario.mjs --api <url>` plays movement control end to end with a real local node (32 checks): a file that stays, the owner's approval, compute on the data's node, kept outputs.

## Workbench

**One workbench, in panes.** The map, the canvas, the results and the chat are panes of one page, each resizable by its edge (double-click an edge to reset it). The *side by side* button beside the Canvas/Results switch shows canvas and results together once there is a result. The chat header can hide the chat (more room for the rest; a chat button in the canvas bar brings it back) or maximise it to a chat-only view at reading width. The layout is kept per browser. The sidebar lists the recent sessions under *New session*; **Tasks** (`#/tasks`) lists every session of the project and every team task in one place and hands a session's task and plan over to the team (it becomes a team task under *Project & team*).

**A result takes the form of its data.** A question about a raster (NDVI, NDWI, slope …) gets the raster: drawn on the map, with its scale and a GeoTIFF. A question about features (hospitals, schools, airports, power plants …) gets the features: drawn on the map, listed, and as GeoJSON (operator *Feature map*). "How many …" asks for a number, so it is counted per zone. Zones come when they are asked for ("by district", "which districts …", "top 5", "average per …"). The chat's result card holds the verdict (checks, acceptance); the results board holds the content (ranking, raster, cautions), so nothing is shown twice.

One page: chat and canvas together.

- **Layout:** the map sits in the middle, its controls (area, *Draw box*, *Use current map view as area*, hide) floating over it; drag its lower edge to resize it. Under the map a switch shows either the **canvas** (the plan) or the **results** (a dashboard, below); a finished run opens its results, a new plan from the chat opens the canvas. The chat is on the right (drag its edge to resize) and holds only the conversation. The session has **one plan**, shown in both places: a plan made in the chat appears on the canvas at once, and every edit on the canvas is the chat's plan as soon as it is validated (against the task, as a run is). A new plan from the chat replaces an edited board with an *Undo* offer; undoing back to the chat's plan restores it exactly. The task card in the chat has the one **Run** button (its ▾ menu has *Run for each year or value…*); ⌘/Ctrl+↵ on the canvas runs the same plan the same way. After a run the canvas marks each step with how it went. The plan and result summaries stay in the conversation; the map does not.
- **Results** are a dashboard under the map, after Tableau's dashboards and stories, built from what the result holds (`web/src/lib/results.ts`):
  - **Story:** a row of story points (*Overview*, *Highest*, *Lowest*, *Over time*, *Change*, *Chosen zones*, *Caveats*, as the result allows). Each has a caption and sets the views: it selects zones and frames them on the map, or plays the periods.
  - **Figures:** headline tiles (zones, median, highest, lowest, checks and criteria met); a ranking of zones as bars; *Over time*, with the median zone, the middle half of the zones as a band and the selected zones as lines; *Before and after* for a change between two periods; a scatter of two *Criteria* for a multi-criteria score; charts the steps made themselves (a re-run against the recorded series); the uncertainty note, warnings and acceptance criteria; *All zones*, a sortable, filterable table with a sparkline per zone. *Steps and checks* (folded) has each step's outputs and checks; *Evidence* opens the run page.
  - **Linked views:** pointing at a zone on the map, in a chart or in the table highlights it in all of them (the map shows a tooltip); a click selects it (again to unselect; *Clear selection*); selected zones are outlined on the map and followed in *Over time*.
  - **Time player:** a result with periods (a loop over years, a trend, a change, or *Run for each year or value…*) gets a time bar on the map: play/pause, step back and forward, a slider, speed (0.5×, 1×, 2×) and repeat; ← → and Space work while it has focus. The map colours every period on one scale, so colours compare across time; the period on the map scopes the tiles, the ranking and the table, and is marked in *Over time* (clicking the chart picks a period). *Result* shows the result again (the trend, the change).
  - The chat keeps a short result card (status, checks, the top three zones) with *Show results*, the **acceptance** of the run (below) and *Evidence →*, the run's full evidence page.
- **Task and plan in the chat:** the chat shows only a short plan card: the steps (clicking one selects its card on the canvas), what is missing, the method note and **Run**. A complete task is planned at once. The task itself is the row of chips over the message box, before *Assets*: *What*, *Where*, *When*, *Result* (green stated, amber assumed, red missing; click one to correct it). *How I read it* (the question restated, assumptions, checks) is a folded line in the conversation above the plan card; the full TaskSpec is the TaskSpec card on the canvas. The plan card ends with its state and **Run**; the result card ends with the acceptance criteria, **Reject** and **Accept**.
- **Runs & acceptance** live in the chat. The result card of a finished run shows the acceptance criteria from the TaskSpec as boxes: *Accept* once all are ticked, or *Reject…* with what went wrong (intent unclear, missing resource, contract incompatible, execution failed, result not acceptable). The ✓ button at the top of the chat (with the number of runs to accept) lists the runs of this conversation or of the whole project, those to accept first; one opens in the workbench. The run page (`#/runs/<id>`, *Evidence →*) keeps the full evidence chain.
- **Sessions:** every conversation is saved on the server in its project (`/api/conversations`), together with its task, plan, last run, sub-tasks and selected assets. At the top of the chat, **+** starts a new session and the clock icon opens the history: search, rename, pin, delete, run history (*Runs → session*); picking a session opens its conversation. Each session has its own canvas (kept in the browser): a new session starts with an empty board that offers four **templates**, each named for what it does (also under *More*): mean of a raster by zone, count of features by zone, index from satellite imagery (Sentinel-2 → NDVI → raster map) and terrain from elevation (Copernicus DEM → slope → raster map). Global data is wired in; inputs that depend on the question are left to fill. A new session always opens on the canvas, also when the previous one was showing Results. Reloading or opening a new tab resumes the project's last session; switching project switches to that project's sessions. Runs record the session that started them (`sessionId`).
- **Favourites and session assets:** any card in the market or on a card page can be starred (`/api/favorites`); *My favourites* filters the market. *Assets* over the message box is the one place products are chosen: a search over the favourites and the market, *Find more in the market →*, and a tick per product (ticking a market product also stars it). A ticked product is an asset of the session and shows as a chip. The canvas has no product panel of its own: it offers the session's assets over the board to click or drag in, and its **+** opens *Assets*; the agent reads it with every message (`assets` in `/api/tasks/parse`), and the planner prefers it where its contract fits and it covers the area (`TaskSpec.assets`). The plan says which assets it used and why it left others out.
- **Missing data:** when no card provides what a task needs, the plan card says so and then: (1) lists sources from the **resource directory** (`server/resources.ts`): entries of the nodes' **data lists** (what GGPG downloads in the background; ready or queued, with progress) in their own slots, then ~45 curated open sources (OSM extracts, GTFS feeds, WorldPop, GHSL, geoBoundaries, JRC surface water, flood databases, ERA5, World Bank, FAOSTAT …), keyed by GeoKG concept: exact, narrower, broader, then *related* (GeoKG `related`, e.g. GloFAS flood-depth maps for a missing flood extent). Data the agent can get has a box: node entries, and the model's suggestions that are direct GeoJSON/CSV links. *Get the ticked data and continue* (`POST /api/gaps/acquire`, progress at `GET /api/gaps/acquire/:id`) has the node download its entries first, or fetches a direct link (https to a public host only, ≤ 30 MB, checked like an upload). The cards become session assets and the task continues: planned again when they provide the missing concept; when they only relate to it and it was the quantity asked for, the task switches to them and says so ("flood extent in Nairobi" → 100-year flood depth by sub-county); otherwise the question is read again with them; (2) asks the configured model for more specific sources (automatically when the directory has none, else on request; `/api/gaps/suggest`), each link tested and marked; (3) states the **data requirement** (concept, kind and geometry, area and bbox, period) and offers an upload: GeoJSON or a CSV of points with lon/lat columns, WGS84, up to 30 MB (`/api/uploads`). An upload becomes a local data card (`gc:data/upload.*`, read by the API itself and clipped to the request area), is made an asset of the session, and the task is planned again with it. Uploads are used only in tasks that chose them; coordinates that are not lon/lat are refused. Rasters are registered on a GeoNode instead.
- **Projects:** owners can rename a project, edit its description, or delete it. Deleting removes its sessions; runs and cards stay, and you cannot delete your only project. The page shows sessions, runs, cards and last activity for each project.

- **Multi-criteria questions:** "Which Wuhan districts have high population density but low bus coverage? Top 3", 非洲哪些国家预期寿命低且人均 GDP 低？前10, or "hospitals per 100,000 people by district". These become one task with a *Criteria* (or *Rate*) chip. The chip shows each criterion and which way it counts (↑ / ↓). Clicking it sets direction, weight and *keep top N*, and a direction the question did not state is shown as assumed. The plan builds one chain per criterion on the same zones, then `zone-score` (normalise to 0–1, flip "lower is better", weighted mean) and `zone-select`, or `zone-ratio` for rates. The run reports the join (zones are dropped, never imputed), whether scores are bounded, how stable the top set is when weights change, and correlated or constant criteria. The plan states that the score is relative to the compared zones.
- **Change over time:** "Population change by county in Kenya between 2010 and 2020", "districts where population grew fast since 2010 and bus coverage is low", 武汉各区2010至2020年人口变化, "countries with the largest decline in forest share since 2000". A *Change* chip shows the two periods. Clicking it edits them (a year, a date range, or "latest") and how change is measured (% change, % per year, difference). Both periods are read from the same dataset and compared zone by zone with `zone-change`. In the plan, the two reads are labelled with their periods. On the canvas, a data node can be pinned to a period in the inspector; two nodes of the same card with different periods compare two times.
- **Trends:** "Population trend by county in Kenya 2000–2020", 肯尼亚各县2000至2020年人口趋势，每5年, "… year by year", 逐年, 历年. The chain is planned once and run as a *loop* over the years (every year, or every n years; at most 40 periods). `zone-trend` then fits a straight line per zone: the slope per year as % of the zone's mean (or absolute), with R². The result has a chart of the five steepest zones. All periods come from the same dataset, and zones missing in any period are left out. The 21-year Kenya trend runs in 45 s, with up to 6 years read at once.
- **Fallbacks:** where another open source of the same data covers the area (WorldPop 100 m in Wuhan and WorldPop 1 km from GGPG; OSM roads and Natural Earth roads), the plan keeps a step ready that reads it instead. It runs only if the first step fails (or, when set on the canvas, if a named check fails). Its result then stands in, the run still succeeds, and the uncertainty note says which source was used. When not needed, the fallback is listed as *fallback, not needed*. The setting `planning.fallbacks` (default on) turns this off.
- **Follow-ups** edit the open task instead of starting a new one: "now do 2023", "only for Hubei", "换成 2020 年", "那亚洲呢？" (same question, another area), "前20" (another count). "只在地图上显示这10个国家" changes only the view. "这些国家的人口呢" asks a new question about the countries the last answer selected (the area becomes that list). Something that points back but changes nothing keeps the task and asks.
- **Areas** are places (country, province, city), regions, country groups or lists of countries. Regions are the countries in them by Natural Earth's UN region, subregion, World Bank region or continent (Asia does not reach into Africa). Groups (Belt and Road with its 150 members, G7, G20, EU, ASEAN, BRICS, OECD, SCO) come from the GGPG node with their source and date, shown in the area note. A group the gazetteer does not know is asked about, never replaced by the study area.
- **The area's boundary comes first.** When the study area has a boundary of its own (a named place with an outline, or a boundary sent with the task as a polygon or a closed line in `area.value.geojson`), that vector is what results are cut to, not its bounding box: the outline goes with every data read (`place`, `clip`), vectors are filtered to it and rasters are cut to it by the data node (cells outside are no-data; the read carries the check `clip.outline`). Everything computed from them (water area, shares, means, class maps) is then about the area itself: surface water in Nanjing in summer 2022 is 680 km² inside the city, where its bounding box holds 1,683 km². Checks that count cells with a value count those inside the boundary. On the map the boundary stays drawn over the result, raster or zones, so a node that cannot cut its rasters is still read against the line. A read that reaches beyond the area on purpose (`reach`) is not cut. Cached results of the same box without the boundary are not reused.
- **GDP and income below the country level.** "GDP per capita by province in China", "湖北各市人均收入", "GDP of Hubei" read the GGPG node's sub-national grids (GDP per capita and total GDP 1990–2024, income as GNI per capita and Gini 1990–2023; a year in the question picks the year). A finer unit in the question, or a place inside a country, switches from the per-country statistics to these; countries are still compared on the national figures.
- **Keeping some zones:** "the 10 countries with the lowest GDP per capita", 人口最多的5个国家, "top 5 provinces" add `zone-select` (top N or bottom N) before the map and the note. After a run the map shows only the result the map step reads (the selection, not every scored zone) and zooms to it.
- **Coverage:** data that does not cover the task area is refused at plan time (`OUT_OF_COVERAGE`: bus stops of one city cannot give bus coverage for 150 countries); partial coverage is a warning.
- **Compound questions**, with parts separated by `;`, "then", "以及" or "然后", become sub-tasks. Each sub-task has its own area, period, plan and checks, and they can all run together.
- **Runs** run in the background: the bar shows progress and a Cancel button. A plan with nothing blocking runs as soon as it is made. **Run for each year or value…** (in the Run button's menu) repeats the plan for every year in a range, or for a list of values of any numeric parameter; the results play the values on the map's time bar and chart them by zone.
- **GeoCard pages:** every marketplace card has a *Details* button, and the card opens its page. A data card's page previews it directly: the coverage, plus a sample read over a small area for peer layers. GGPG rasters show a summary and the area read, not an image. Operators and models have *Try it with demo data*. For each input, `GET /api/cards/:id/demo` suggests runnable data that fits the port, open layers that cover the demo area first, and the catalogue-only sources. *Open demo on canvas* builds the step; a guide explains how to bring or update your own data.
- **Canvas:** a plan reads from a **TaskSpec** card (the input: goal, where, when, result; its *area* port feeds the steps that read the task's area) to a **Report** card (the output). Outputs that answer the task (their concept matches the TaskSpec's outputs, else the last outputs) are wired to the Report card with dashed lines. Before a run the Report card says what the report will hold; after it, it counts the maps, charts, tables, notes, data sources and references, shows whether the run is accepted, and opens the report (HTML, or Markdown). Selecting it lists the report's question, data, method, results and references. The inspector and the validation list float over the board when something is selected or the validation tag is clicked. Drag from an output to an input to connect; wheel or drag pans; ⌘/Ctrl + wheel or a pinch zooms; Shift-drag selects a box; F fits the view; ⌘Z undoes; ⌘↵ runs the plan. Other features:
- **Maps in the report:** the report draws every layer the run made. The first map shows the zones coloured by their value, with as many zone names as fit. Each picture of a grid (a classification, an index, an extent) gets a map of its own with the zone borders over it, up to eight per result. Points, lines and areas a step made are drawn on every map, and the study area's boundary lies on top. Each map has a north arrow, a scale bar, longitude and latitude along its edges, and a legend with one entry per layer. A run whose result is only a grid has a map in its report too. Exported reports (HTML, Markdown) carry the pictures inside the file; the code is `server/report-figures.ts`.
  - **Save as solution** stores the selection, or the whole board, as a workflow card.
  - Solution cards that declare outputs are added as **one step**, with their exposed inputs as ports; *Expand into its steps* in the inspector replaces the step with its steps, wired the same way. Older solution cards expand when added. Saving a selection whose steps read from outside it exposes those inputs instead of refusing.
  - **Loops:** select steps and choose *Run for each period…* (years) or enter parameter values. The steps show *× n · 2000–2020* and look stacked. Their time-indexed data reads follow the loop (*each period*). A wire from a loop to a step outside it reads all runs (thick wire, *all runs*) or one run (*first run*, *last run*). The inspector edits the values or removes the loop.
  - **Fallbacks:** select two steps and choose *Use B if A fails*. A dashed arrow joins them, and the fallback is dimmed. The inspector sets when it runs: if the step fails, and/or if a named check fails (e.g. `join.complete`).
  - After a run, a loop step shows the worst status of its runs; a step that was replaced and a fallback that was not needed are marked.
  - Each step can carry a note.
  - Drafts are kept in the browser.
  - After a run, selecting a node shows that step's output.
- **Cases & solutions** are GeoCards in the marketplace (`#/cases` opens that filter). A case card's page shows the study's question, chapters and parameters, the regions on a map, and *Reproduce on the GeoNode*, which plans the case in the workbench. A solution card's page has *Open on canvas*, which loads its steps.

### Runs: cache, jobs, reproducibility

- **Step cache:** a step is reused from an earlier run when its card version, parameters, area, period, place and the identity of every upstream input are the same, and its files still exist. Entries expire after 72 h (`GH_CACHE_TTL_H`), because sources such as OpenStreetMap and CHIRPS change. Evidence marks a reused step with `cachedFrom`. Send `cache: false` to force a fresh run.
- **Parallel steps:** a run starts every step whose inputs are ready, up to 6 at once (`GH_RUN_PARALLEL`). Each node takes at most 4 calls at once (`GH_NODE_CONCURRENCY`, or `GH_NODE_CONCURRENCY_<NODE>`), shared by all runs. A card can limit itself further with `invocable.concurrency`; cards that share an upstream share a key. The GGPG OpenStreetMap cards share `overpass` with a limit of 1, as the Overpass fair-use policy asks. The two periods of a change, or the criteria of a ranking, are read side by side: the Kenya 2010–2020 change takes 9.3 s instead of 17.5 s.
- **Retries:** a call that fails for a reason unrelated to the request is retried up to twice, with backoff from 2 s (`GH_RETRY_BASE_MS`). Such reasons are a timeout, a refused or reset connection, HTTP 5xx or 429, quota exceeded, or an upstream outage a node reports, such as an Overpass 504. Each retry uses a fresh request ID. A request the node rejected (contract unmet, unknown card, bad argument, permission) fails at once. Cards can set `invocable.retries` (0–5) and `invocable.timeoutS` (default 600 s; 1800 s for the tiled OSM cards). A retried step shows `retry` checks and `attempts`, and the run is tagged *n step(s) retried*.
- **Replanning at run time:** a step that fails (after its retries) and has no fallback is handed back to the planner, which swaps each data card it reads for another open source of the same data that covers the area (another node first). The patched plan is checked by the validator; only then does the new step (`s1r1`) run, and its outputs stand in for the failed step's. The run succeeds, the failed step shows *replaced by s1r1*, and the uncertainty note says what was swapped. Steps inside a loop are not replanned (a series comes from one source). Settings → *Replan failed steps during a run* (`planning.replan`, default on).
- **A failure skips only what needs it:** steps that don't depend on a failed step still run, and their results are cached. The steps that do are recorded as *not run: needs s3, which failed*, so one run reports every failure. The run's status is still *failed*.
- **Timing:** each run records its wall time, the steps' total work, the peak number of steps running at once, and the slowest chain of steps (*Runs*: "9.4 s (work 19 s) · up to 2 at once"; the chain is shown on hover and marked on its steps).
- **Jobs:** `POST /api/runs {async: true}`, `/api/runs/sweep` and `/api/runs/batch` return a job. A job runs up to 3 items at once (`GH_JOB_PARALLEL`); three years of a Kenya sweep take 15 s instead of 36 s. `GET /api/jobs/:id` reports progress (with the steps running now), and returns the run or a per-zone comparison once it ends. `POST /api/jobs/:id/cancel` stops a job: steps not yet started are skipped. Jobs are saved in the store.
- **Resume:** a job that was running when the server stopped comes back as *interrupted*. The workbench shows *Run interrupted · Resume*, and also offers Resume for a batch with failed or cancelled items. `POST /api/jobs/:id/resume` re-runs only the items that did not succeed, with the step cache on, so finished steps are reused. A job can be resumed once, and the quota counts the items it re-runs.
- **Manifest:** `GET /api/runs/:id/manifest` (*Runs → Manifest*) contains the task, the plan with pinned card versions, a SHA-256 of every card, data reads, nodes, software versions and drift since the run. *Re-run* executes the same plan and task again without the cache. A card whose version changed since planning is reported as `VERSION_CHANGED`.
- **Periods:** a data read pinned in the plan (`card:<id>@2010`) asks for that period. Otherwise the task period is sent when the data is time-indexed, or when you stated a period that the data covers ("GDP per capita in 2015").
- **Store:** `data/store.json` is written compactly and atomically. Large map previews in run evidence are thinned, with values untouched and the full file linked. An unreadable store is moved aside, never replaced by an empty one.
- **Plausibility:** results and data reads are checked against the physical bounds of their concept (`range.plausible`; for example life expectancy 15–100, percentages 0–100, a score 0–1). The task's acceptance criteria include the check where bounds are known.
- **Uncertainty in numbers:** zonal means carry each zone's standard deviation, minimum, maximum, the share of the zone that has data, and the number of raster cells. The uncertainty note states the spread across and within zones, and names the zones with partial data or very few cells.

### Benchmark

`bench/complex-tasks.json` holds complex questions: country statistics, compound questions, follow-ups, sweeps, Chinese questions, point counts, multi-criteria rankings, rates per population, changes between two periods, trends over a series of years (`expect.loop`: the plan has a loop of at least n values), fallbacks (`expect.fallback`), open-goal indicators, tiled OSM queries, and an expected honest refusal (`expect.gap`: the plan must report the concept as not found rather than invent a chain). `npm run bench` asks each one through the API, as a user would. It reports discovery, composability and, with `--run`, execution and acceptance separately, and writes `data/bench/<time>.json`:

```bash
GH_BENCH_URL=http://127.0.0.1:8787 GH_BENCH_USER=you GH_BENCH_PASSWORD=… npm run bench -- --run
```

## Expert skills (fields of GIS application)

The agent reads a request the way a specialist of its field would. Ten fields have an expert skill, one Markdown file each in `server/expert/skills/`:

territorial spatial planning and land management · surveying, mapping and location-based services · natural resources and eco-environmental monitoring · disaster emergency management and public safety · meteorology, hydrology, water resources and ocean management · precision agriculture and forestry · transportation, logistics and smart cities · public health and public services · commercial site selection and real estate · energy, mineral resources and geological exploration.

A skill says how an expert reads the field's requests (what "suitable", "coverage", "risk" or "enough" mean there), the method, the defaults, the cautions, and when to ask. Its front matter lists the words that signal the field (English and Chinese) and the goals and operators of the platform it uses; only those that exist at the time are shown to the model.

- **Choosing the field:** by the words of the message and the task's goals (`matchSkills`), and by the model, which sees the list of fields and names one. A follow-up that says nothing itself keeps the conversation's field. The field is recorded on the task (`TaskSpec.expertise`) and shown on the task card under "Read as".
- **Where a skill is used:** the task interpreter (reading and assumptions), the planner (method, defaults, cautions as plan assumptions), chat answers, and failure diagnosis (defaults and cautions).
- **Changing them:** edit a file or add one with the same sections; the files are read when the API starts. `GET /api/expert-skills` lists them. `server/expert/expert.test.ts` fails when a skill names a goal or operator the platform does not have.

## Case studies from accepted runs

An accepted run can be published as a **case study** (*Runs & acceptance → Publish as a case study*). A case
corresponds to a TaskSpec without being one: the TaskSpec is what one person asked for once, the case is what was
learned and how to repeat it. Its record (`shared/schema/casestudy.ts`, `server/casestudy.ts`) has three parts:

- **the run as it was** (`frozen`, read-only): the TaskSpec, the plan, each step's card, version, node and checks, the
  result summary, the acceptance criteria and whether they were met, caveats, assumptions, citations, the manifest digest;
- **what a reader may change** (`params`): the study area, task parameters and step parameters the author ticks, with
  this run's values as defaults and the card's own limits. Everything else repeats as it ran. Periods written into the
  plan's data references (`card:…@2020`) are part of the method and are not parameters;
- **the narrative**: title, question, findings, limits, method, references, licence of the text. The form starts from
  the run's report; title, question, findings and limits are required.

The case travels with a workflow card (its method) through the **review queue**, where reviewers also see the case's
own checks: the run is accepted, every step finished, checks and acceptance criteria passed, every card is open to
readers, input licences, what readers may change. Approving or rejecting the card decides the case. Approved, it is
listed under *Marketplace → Cases & solutions*, its card page shows the narrative, the original run and
**Reproduce in the workbench** (`POST /api/cases/:id/task` returns the published TaskSpec with the reader's values and
the plan that ran; the plan is checked against today's catalogue before it opens), and it becomes a `CaseStudy` in the
knowledge graph (answers its concept, uses its data, is implemented by its method, cites the DOIs among its references).

A case that rests on cards people outside the project cannot use (a local workspace, a guest node, an unreviewed
upload) is **kept inside its project** and is not submitted. A rejected case goes back to its author, who can change
it and submit again; the author can withdraw a case, and its method stays as a plain solution.

API: `GET /api/runs/:id/case-draft`, `POST /api/runs/:id/publish-case`, `GET /api/cases`, `POST /api/cases/:id/task`,
`DELETE /api/cases/:id`. The built-in ENSO crop-risk case is still defined in `server/cases/nino.ts`.

### Checking a build beside the dev stack

`API_PORT=8797 PORT=8198 npm run preview` builds the web app into a temporary folder and serves it on
`127.0.0.1:8198`, forwarding `/api` to the API on `API_PORT`. Use it to look at a production build, or to point a
browser at a test API with its own store (`GH_STORE_FILE`, `GH_SECRETS_DIR` …) while `npm run dev` keeps running:
Vite allows one dev server per project, and this is not one.

## Layout

```
shared/schema      GeoCard, TaskSpec, Plan, runtime specs (zod; source of truth)
shared/validator   contract validator (pure; used by planners, canvas and executor)
schemas/           generated JSON Schema
server/            HTTP API, store, retrieval + GeoKG, planners, executor
server/search      the one search and its providers (cards, gazetteer, knowledge, GeoKG, resources)
server/kg          knowledge graph, GeoKG node client, links from knowledge to places
server/routes-*.ts routes by feature (knowledge and search; collaboration); the rest in server/index.ts
server/sdk         GeoNexus adapter (registry HTTP + GeoMCP JSON-RPC)
geonode/           Python GeoNodes on GeoNexus-SDK 1.2.0: launcher, skills, data fetcher
geonode/local.py   connector for a local workspace (a folder on your computer, served as a private SDK node)
web/               React + MapLibre app, i18n (en, zh-CN)
web/src/pages/workbench   the workbench's parts: Task, Gaps, Runs, Report, Answer, Sessions, MapPane, Layout
docs/specs.md      spec notes and API table
docs/workspaces-and-collaboration.md   workspaces, plans, reports, publishing, shared tasks
prototype/         the earlier static prototype
```

## Federation (GeoNexus-SDK 1.2.0)

`geonode/main.py` runs, on loopback:

- **geoharness-registry** (:8790): GeoCards, skills, node health observations and the review queue (pending → approved / rejected). Writes need `GH_REGISTRY_KEY`, which `npm run dev` generates per start.
- **gh-data-01** (:8791): owns the data GeoCards. Its `layer.get` skill serves a layer only after the GeoMCP contract gate has checked the request's bbox, CRS and period against the card (error 2000 otherwise).
- **gh-compute-01** (:8792): the operators in `geonode/skills.py` (network service areas, coverage ratios, raster alignment, exposure overlay, zonal statistics, zonal mean, zonal density, class share, point count, buffer, reproject, choropleth, uncertainty note). Every check in a run's evidence is computed by the node.

The API talks to them only through `server/sdk/geonexus.ts` (registry HTTP + GeoMCP JSON-RPC). Other GeoNexus nodes can be onboarded by URL; their cards enter the review queue.

### Nodes on other hosts and long calls

- **Data by link, not by path:** every file a run hands to a node goes with a short-lived link (`/api/blob/<token>`, one file per link, no session, 2 h by default, `GH_BLOB_TTL_MIN`). A node that cannot read the path downloads the link into its own inbox, once per file version. Links point at `GH_PUBLIC_URL`, which must be reachable from the nodes (e.g. `http://100.83.183.86:8188`, the dev server, which forwards `/api`); the default is the local API.
- **Results come back:** a node whose disk does not have the run folder writes into its own folder and says so (`stored_on_node`); the run copies the files back through the node's `GET /artifact` and records a `transfer` check. Nodes on this host write into the run folder directly, as before.
- **Long calls are jobs:** the nodes here and the GGPG node answer every call within 20 s (`GH_NODE_WAIT_S`). A call still running then continues as a job on the node, and the run collects it with `job.status` (long-polled), so no connection is held for minutes and a dropped connection loses nothing. The job bar shows *s3 (job on ggpg, 4 min)*; the step records a `job` check. A node restart forgets its jobs: the call is run again. Nodes without `job.status` are called as before. `geonode/portable.py` does all of this for a node; the GGPG node has a copy.
- **A second compute node:** `python -m geonode.remote` serves the same operators as gh-compute-01 under its own name (`GH_REMOTE_NAME`, default gh-compute-02; `GH_REMOTE_PORT` 8794; `GH_REMOTE_WORKDIR`; `GH_NODE_HOST` to listen on, e.g. a Tailscale IP). `GH_NODE_ROUTE=gh-compute-01=gh-compute-02` (or `=http://host:port` for a node not in the registry) sends a node's work to it. `GEONODE_ISOLATED=1` makes a node act as if it were on another host, reading nothing outside its own folder; `server/federation.test.ts` uses that: the Wuhan ranking's seven compute steps run on such a node, which downloads its inputs (including the 100 m WorldPop raster), and the results are identical to the local node's.

### Peer GeoNodes and the ENSO crop-risk case

`GH_PEERS` (default `nino-crop-risk=http://100.83.183.86:9851,ggpg=http://100.83.183.86:9861,oge=http://127.0.0.1:8793,geokg=http://100.83.183.86:9871`) lists external GeoNexus nodes. On start, the API reads each peer's `geo.describe` and imports its cards into the registry. A peer that publishes skills but no cards (GeoKG) is not in the registry; it is listed as online with its skills while it answers (health checked once a minute). A node's API key comes from `GH_NODE_KEY_<ID>` or `~/.config/geonexus/<id>.key` and is sent only to that node.

The **nino-crop-risk** node serves the study in `/Users/mu/repos/nino` (its own GeoNexus factory node in `revision/geonode`; `npm run dev` starts it if `/health` fails). `server/cases/nino.ts` turns its 97 cards into GeoHarness cards:

- served tables become `gc:data/ninocrop.*`;
- the forecast, flavour, FDR, value and yield models become operators and models callable from plans and the canvas;
- `python -m geonode.nino` extracts the 18 study regions, which gh-data-01 then serves as `gc:data/ninocrop-regions`.

The case is the published workflow `gc:workflow/nino-crop-risk-case` (17 steps). From its card page (*Marketplace → Cases & solutions*), or a question such as "reproduce the ENSO crop-risk case at lead 3", it re-runs every chapter on the node. Two operators on gh-compute-01 check the results: `table-compare` checks each result against the study's recorded table, and `region-join` maps exposure onto the regions.

### Indices from imagery: what a question gets

Goals `indicator.ndvi`, `.evi`, `.ndwi`, `.ndbi` (and `indicator.slope`) are answered per zone like any indicator, and
for the imagery ones the **raster itself is a result too**: the step *Raster map* (`gc:operator/raster-map`) draws it
on the map with its colour scale and offers the GeoTIFF. When the question names no zones ("compute the NDVI of New
York") the raster is what the map shows first and the map by zone waits in the legend; "by district" puts the zones
first. A click on a legend entry switches a layer on or off.

- **Period.** A month ("July 2026", "2026年8月"), a season ("summer 2025", "2026年夏季"; three months, by hemisphere)
  or a year. With none, the last full summer is used (the last 12 months in the tropics) and the task says so:
  "latest" would be winter for half the year.
- **Cell size.** "at 10 m", "30 m resolution", "10 米分辨率" or "full resolution" goes with the data read
  (`resolution_m`). Without it Sentinel-2 NDVI is 10 m up to ~40 km across and coarser beyond; asked for, 10 m up to
  ~64 km. A result always says the cell size served and, when it is coarser than asked, how small an area would get it.
- **Source by period.** A source whose record starts after the period asked for is ranked after one that reaches
  back, so years before 2017 are read from Landsat.

### GGPGNode: global public goods

GGPG's data list (`GGPGNode/DATALIST.md`, with download URLs) is downloaded in the background and every entry becomes a data card in the **Marketplace** when ready; the *Theme* chips there filter data cards by geospatial, environmental, social and economic data, and a data card's page lists its source and download links. GeoHarness reads the list every 2 minutes and reloads a node's catalogue when new entries are ready.

**ggpg** (`/Users/mu/Repos/GGPGNode`, :9861; `npm run dev` starts it if `/health` fails) serves open global data:

- WorldPop 1 km (2000–2020), Copernicus DEM 90 m, ESA WorldCover 2021 and CHIRPS v3 monthly rainfall;
- **optical imagery** (`ggpg/imagery.py`), composed on request from public STAC catalogues, nothing stored whole:
  *Sentinel-2 surface reflectance* and *NDVI* (10 m, 2017 onwards), *Landsat surface reflectance* and *NDVI* (30 m,
  1982 onwards) and *MODIS NDVI* (250 m, 16-day, 2000 onwards). Each is a level-4 card: it reports the scenes and
  dates used, the share of cloud-free cells and value bounds. The planner takes Sentinel-2 for a city, MODIS for a
  country, and Landsat when the period asked for is before Sentinel-2 ("NDVI of New York in July 2005");
- **spectral-index operators** that run on the node, next to the composite: NDVI, EVI, SAVI, NDWI, MNDWI, NDBI, NDMI,
  NBR (`gc:operator/ggpg.index-*`, skill `spectral-index`). They read bands by name, so one operator serves
  Sentinel-2, Landsat or an upload;
- **WhiteboxTools, imported in bulk** (`ggpg/wbt.py`): 342 raster and vector tools (terrain, hydrology, filters,
  raster maths, overlay, rasterise/vectorise; vectors pass as GeoJSON)
  as operator cards `gc:operator/wbt.<tool>`, generated from the tool's own parameter list. They are **level 2**:
  the card says what files go in and come out, not what the result means, so the planner never picks them on its
  own; they are for the canvas. Slope, aspect and hillshade are reviewed and **level 4** (meaning stated, results
  checked), so "slope by district in Nairobi" plans as `wbt.slope(Copernicus DEM) → zonal mean → map`;
- country, province, county and district boundaries (Natural Earth, geoBoundaries). geoBoundaries ADM1–3 for all 252 countries are downloaded in the background (ADM1 first; `GGPG_BOUNDARIES=0` turns it off; progress under `boundaries` in the node's data list). Once every country of a request is on the node, up to 120 countries are served at ADM1 and 40 at ADM2/3 (otherwise 12 and 8). Countries geoBoundaries has no layer for are remembered;
- regular **grid cells** over the request area (`grid-cells`, concept `zone.grid`): zones where boundaries are missing, e.g. a box drawn on the map. About 10 cells across the longer side, or `params.cell_deg`; at most 2,500 cells;
- populated places, Natural Earth lakes and reservoirs (`water.surface`);
- OSM bus stops (≤ 1°×1°) and the walkable street network (≤ 0.5°×0.5°), so bus coverage works for any city (Nairobi: 310 stops on a 208,000-node walk graph; walking service areas use the UTM zone of the area);
- OSM hospitals and schools. These are live Overpass queries, fetched one 3° tile at a time (a whole country such as Kenya is 11 tiles). Tiles are cached for a day, and a tile the servers time out on is split into four and retried. Areas over 150 square degrees (`maxAreaDeg2`) are refused at plan time;
- WorldPop 1 km population for every year 2000–2020: the request period's year, 2020 if none;
- 30 World Bank WDI indicators per country, among them GDP, population, health (life expectancy, infant mortality, physicians, hospital beds, health spending), society (urban share, population growth and density, unemployment, Gini, literacy), infrastructure (internet, drinking water, electricity), and energy and environment (renewables, energy use, CO₂ per capita, PM2.5, forest area). Each has its own GeoKG concept, so it is askable as an open goal ("unemployment rate by country in Europe", 南美各国互联网使用率).

Sources and licences are in its `SOURCES.md`. When a peer offers a `catalog.cards` skill, `server/peers.ts` imports the cards it returns. It accepts only cards bound to that peer (`geomcp://ggpg/…`).

The node's `place.find` skill resolves place names in questions, in English or Chinese: country groups and regions first, then provinces, countries and cities; a name that overlaps a longer one does not count (南亚 in 东南亚, 美国 in 拉美国家). `place.get {key}` returns one place with its members (and, for groups, their names in English and Chinese) and bbox, `place.groups` the groups and regions it knows. Place keys: `ne0:<ISO3>`, `ne1:…`, `grp:<id>` (a group, `ggpg/groups.py`), `rgn:<id>` (a region), `iso:<ISO3>,…` (a list). For groups, regions and lists, countries are kept by membership, not by shape (the Vatican lies inside Italy but is not a G7 member), and one zone per country. The parser then builds *indicator* tasks, for example "population density by district in Nairobi", 去年北京各区降水量 or "how many hospitals per district in Wuhan". The planner chains layer → `zonal-*` / `class-share` / `point-count` / `line-density` → choropleth → uncertainty note (`line-density`: road length per km², geodesic on WGS84, a road along a border split half to each side; "road density in Belt and Road countries", 武汉各区路网密度). Its fit scoring only picks data that covers the area, preferring local high-resolution layers over global ones, and a source that takes only small requests (a live OpenStreetMap query, `maxAreaDeg2`) over a generalised world layer when the area fits: Nairobi's roads come from OSM, a continent's from Natural Earth 1:10m. A bare measure word ("density", 密度) does not pick a goal on its own. The named place goes to the data node as `params.place`, which keeps only units inside it.

- `GET /api/goals` lists the goals.
- `POST /api/tasks/regoal {task, goal, map}` re-parses a question with a goal the user picked in the TaskSpec.

If the configured LLM fails, `POST /api/tasks/parse` returns `llmError`, and the chat shows the reason instead of failing silently.

**Detailed boundaries.** Administrative units at levels 1–5 come from geoBoundaries, OCHA COD-AB (with P-codes) and,
for China's prefectures and counties, DataV (adcodes; *no open licence*, display and lookup only, `GGPG_DATAV=0` on the
node turns it off). Districts are found by name ("Where is Kibra?", 洪山区人口密度; a name used twice, such as Hongshan in Wuhan and in Chifeng, needs its city or province) and
outlined on the map (`GET /api/places/:key/shape`). Level words map per country: Kenya's *counties* are first-level
units (`COUNTY_L1` in `server/planner/taskparse.ts`), *sub-counties* the second; wards, communes, 乡镇 and 街道 are
level 4, villages level 5; a district named as the place splits into the level below it.

**Case studies from published papers.** The node publishes nine reproducible case studies with their papers
(`catalog.knowledge`): Rural Access Index (SDG 9.1.1, Iimi et al. 2016), population exposed to 100-year floods
(Rentschler et al. 2022), population within one hour of healthcare and travel time to healthcare (Weiss et al. 2020),
travel time to cities (Weiss et al. 2018), relative wealth by district (Chi et al. 2022; data CC BY-NC), 2SFCA spatial
access (Luo & Wang 2003), forest loss (Hansen et al. 2013), degree of urbanisation (Dijkstra et al. 2021) and SDG 11.2.1
transit access. Each is a goal the planner recognises ("Rural access index by county in Kenya", 孟加拉各区百年一遇洪水
暴露人口比例) with its own acceptance check, and runs on the operators `pop-share-where`, `access-share`,
`two-step-fca` and `point-mean` (`geonode/skills.py`). The node also discovers more data and papers daily (Zenodo,
OpenAlex); those stay *candidates* until someone reviews and adds them.

### GeoKG: the knowledge graph behind chat, search and planning

`server/kg/` organises what the platform knows as a typed graph (`ontology.ts`: 18 classes, 18 relations), built from
the GeoCards, the concepts, the planner's task templates, the peers' case studies and papers, their discovery
candidates and a curated GIS knowledge base (`gis.ts`: 11 methods such as zonal statistics, 2SFCA, network service
area, exposure overlay, Degree of Urbanisation; 10 principles such as "sum counts, never average them"; 10 pitfalls such
as MAUP, the ecological fallacy and buffering in degrees; each with its references by DOI). With the GGPG peer it has
about 1,200 nodes and 2,800 edges.

Retrieval (`graph.ts`) scores nodes by words (BM25-like, English stems and hyphen parts, Chinese bigrams, a bonus for
naming a label in full), then spreads two hops along the relations, weighted per relation and damped at hubs. It feeds:
- **chat**: answers to questions ("How is the rural access index computed?", 两步移动搜索法是什么, "Should I average
  population counts by district?") cite the case study, its paper and the relevant principles; the case's example is
  offered as a next question. The model gets the same lines as context and is told never to invent references;
- **search**: card search adds cards the graph reaches from the case studies and methods a query names;
- **planning**: the planner's prompt carries the matching case studies, and a plan names the published method it
  follows (`method` on `POST /api/plan`, shown on the plan card with the paper and its caveat).

Discovered candidates are findable and shown as "not yet reviewed or on the platform", never planned with or cited.
This graph is the **live** layer of the *Knowledge services* page (below): it is rebuilt whenever cards, concepts or
peer knowledge change.

### GeoKG node: 125,264 geo-entities over GeoMCP

The base geo-entities live in a separate service: the user's **GeoKG** content package
(`/Users/mu/Repos/GeoKG`, github.com/muyang/GeoKG, an extension of `geonexus.kg`) run as a GeoNexus GeoNode
(`geokg-node`, :9871, key `~/.config/geonexus/geokg.key`; `npm run dev` starts it if `/health` fails). It builds the
graph at start (under a second, ~260 MB) with **125,264 base entities and 136,917 relations, none derived**: 70,169
GeoNames populated places (population > 5,000, with coordinates, population, feature code and Chinese names), 47,713
admin2 and 3,858 admin1 units, 249 UN M49 countries and 29 regions, the SDG framework (17/169/251), 1,044 WMO OSCAR
satellites and 1,244 instruments, hazard, climate and land-cover classes and a glossary. Every entity carries its
origin (`curated` / `expanded`), source, tier, licence and retrieval date; GeoNames is CC BY 4.0 and credited where it is
shown. Places are `LOCATED_IN` their finest admin unit, capitals `CAPITAL_OF` their country, seats `SEAT_OF` their unit.

Skills: `kg.stats`, `kg.search` (English, transliterated and Chinese names, ids, SDG codes; ranked by population and
admin level), `kg.entity` (properties, provenance, admin path, relations both ways), `kg.graph`, `kg.within` (places
inside a country or unit), `kg.near` and `kg.link` (entity linking in a text). GeoHarness keeps no copy:
`server/kg/geokg.ts` calls the node through `geonexus.execute`, caches answers for 10 minutes and fails fast while the
node is down (the rest of the platform does not depend on it). It is used by:
- **Knowledge services** (below): the **prior** layer;
- **chat**: places a question names that the gazetteer did not resolve (a town, a district) are linked on the node and
  given to the model as facts ("GeoKG geo-entities the message names"); without a model the answer says where the place
  is and how many live there (GeoNames);
- **API**: `GET /api/kg/geo/{status,search,entity/:id,within/:id,near,graph,link}` (signed in; 503 when the node is down).

### Search, products, knowledge and the chat: how they fit

Four things, each with one job:

| | What it is | Where it lives |
|---|---|---|
| **Products** (GeoCards, the public goods) | what can be used and run: data, operators, models, workflows, skills | the registry (`server/store.ts`, peers' catalogues); the Marketplace browses it |
| **Knowledge** | what is known *about* products and places: concepts, methods, principles, pitfalls, case studies with their papers; places, administrative units, countries, SDGs, satellites | the knowledge graph (`server/kg/graph.ts`) and the GeoKG node (`server/kg/geokg.ts`). It explains and connects; it is never run |
| **Search** | one service that finds any of them | `server/search/` |
| **Chat** | a client of the same search, plus the planner: an answer is what the search found with a sentence on top; a computation becomes a TaskSpec and a plan | `server/planner/` |

**One search** (`server/search/index.ts`, `GET /api/search?q=&kinds=&sources=&types=&limit=&lang=`). Every source is a
*provider* with the same interface (`server/search/providers.ts`): `cards` (the registry), `gazetteer` (places usable as
a task's area), `knowledge` (the graph; cards are found as cards), `geokg` (the GeoKG node's reference entities) and
`resources` (open sources outside the platform, only when asked for). A search returns typed hits (`card`, `place`,
`knowledge`, `resource`), the concepts matched, and which providers failed; a provider that is down is reported, never
fatal. **A new source is one `registerProvider(...)`**: nothing that searches changes.

Everything that searches uses it: the search box in the top bar (⌘K, on every page), *Assets* in the workbench,
Knowledge services, and the chat's answers (`Answer.hits`). The web shows hits with one component
(`web/src/components/Hits.tsx`, hook `web/src/lib/search.ts`): type, name, one line, and the same actions everywhere
(open; star and *Use* in the task for a product; *Ask* for a place). The Marketplace keeps its own filtered grid
(`/api/cards`), over the same card search.

**Links from knowledge to places** (`server/kg/bridge.ts`). A node of the graph *names* a GeoKG entity (entity linking
on its name, summary, keywords and example) or *covers* one (a regional card covers the largest place in its box). The
links are kept, not guessed on each read: they are stored with a hash of what was linked (`data/geo-links.json`), only
new or changed nodes are sent to the GeoKG node, they are there at start-up and while the node is down, and everything
is linked afresh once a day.

**Knowledge services** (`#/kg`) is one graph of things, not two layers:

- one search box (any language) and a type filter; results are the shared hit list, grouped into products, places and
  knowledge; three views of the same result: **Graph** (dashed lines: names or covers a place), **Map** and **List**;
- one page for any node. A product, method or case study shows *Where* (the places it names or covers). A place shows
  *On the platform for this place* first: the data, case studies, workflows and methods that name it, directly or via a
  place inside it, then its facts and provenance, and a question to ask in the chat;
- without a search the map shows every place and country the platform's products and knowledge are about.

The chat is told the same links: when a message names a place, the model gets the reviewed cards, case studies and
methods that name it (discovered candidates and papers are left out). When the GeoKG node is down, everything else
works and the page says so.

API: `GET /api/search` (above), `GET /api/kg/graph` (the overview, or `?q=` the graph of a search), `GET /api/kg/node/:id`,
`GET /api/kg/geo/entity/:id` (with what the platform has there), `GET /api/kg/geo/within/:id`, `/near`, `/graph`,
`GET /api/kg/layers` and `/bridges` (counts and link state). These routes are in `server/routes-knowledge.ts`.

### OGE (Open Geospatial Engine, mgEarth)

`geonode/oge.py` runs with the local nodes as the **oge** bridge (:8793). It adapts http://47.107.61.86:

- `catalog.cards` imports OGE's public catalogue as GeoCards: 12 data products (`gc:data/oge.*`: Landsat 8/9 L1/L2, ASTER 30 m and ALOS 12.5 m DEMs, Sentinel-2 monthly, SDG 15.3.1 sets, vector base data) and 105 operators (`gc:operator/oge.*`). Signatures come from each operator's `definitionJson`. The 20 AI sample datasets are not imported, because OGE describes them only to signed-in users.
- OGE objects stay on OGE. `layer.get` and `op.<Operator>` return a *reference*: the OGE Python script that builds the value. For footprinted products, `layer.get` first checks OGE's public scene search, so an empty area fails early.
- A reference is evaluated (`oge.export`, via `computation-api/executeCode`) only when a GeoHarness step consumes it, or when it is a final result. The compiled script is always saved as `oge-script.py` in the run folder.
- Running needs an OGE account. Enter it under *Settings → OGE*, set `OGE_USERNAME`/`OGE_PASSWORD`, or create `~/.config/geonexus/oge-account.json` (mode 0600). Without an account, OGE steps still validate and compile.
- Cards that need access granted (`auth: request`) rank below open data covering the same area, so indicator plans keep using GGPG unless OGE is chosen on the canvas.

## Analysis from imagery, change, hazards and siting

Beyond statistics by zone, the workbench plans and runs these kinds of task from a sentence. Each is a chain of
public operator cards (20 of them, `gc:operator/…`, on the compute node) that the planner assembles from their
contracts; none is a fixed recipe.

| Ask | What is planned | Result |
|---|---|---|
| "Surface water extent in Wuhan in summer 2023" | reflectance → MNDWI → threshold by Otsu's method | a yes/no raster, its area, the threshold and how well it separates |
| "Water extent change in Wuhan between 2019 and 2023" | the same chain at both periods (a loop), share by zone, change by zone, and the two extents compared cell by cell | change by zone, and a raster of lost / kept / gained |
| "NDVI change by district between 2019 and 2023" | NDVI by zone at both periods, change by zone, and the two rasters differenced | change by zone, and a raster of decrease / increase judged against the scene's own median change |
| "Burn severity between June and August 2023" | the image before and the image after → NBR of each → dNBR, water left out | USGS severity classes, burned area, dNBR |
| "Detect buildings from satellite imagery" | reflectance → built-up rule (NDBI − NDVI, not water, not vegetated) | built-up raster and area, with the confusion warning |
| "Unsupervised classification into 5 classes" | k-means on the bands | spectral classes, numbered by greenness, with suggested names |
| "Classify land cover from Sentinel-2 imagery" | reflectance of the season and of the opposite season + a reference land-cover map → a small neural network | classes, area per class, agreement on held-back cells (overall, per class, kappa) |
| "Population exposed to earthquakes by prefecture since 2020" | epicentres of M ≥ 6 buffered 50 km, people inside counted | share by zone; events just outside the area (offshore) are read too |
| "Population exposed to typhoons by province in 2023" | tracks buffered 100 km | share by zone |
| "Best counties for a solar farm: high radiation, low slope, close to power plants. Top 5" | one chain per criterion, distance to the nearest plant by zone, weighted score, selection | ranking, the top five, the criteria and their directions |
| "Distance to the nearest hospital by county" | mean straight-line distance over each zone | km by zone |

What the runs showed on real data (test instance, GGPG imagery, 2026-12-19): Wuhan surface water 2,052 km² in summer
2023; water 1,942 → 1,972 km² from 2019 to 2023 (320 lost, 351 gained); Rhodes, June vs August 2023: 147 km² burned,
10.4 % of the land seen; Wuhan land cover in seven classes at 69.5 % agreement with ESA WorldCover (κ 0.57) from two
seasons, against 64.9 % from one; Japan since 2020: 66 epicentres of M ≥ 6, 6.4 % of people within 50 km.

Limits that matter:

- Imagery is served for a few square degrees per request (Sentinel-2: 4, Landsat: 9), and coarser than its source
  for large areas. A city or an island works; a country does not, and the plan says which data card set the limit.
- Extraction by an index rule confuses bare soil with buildings and shadow with water; the step says so.
- Agreement with a reference map is not accuracy against the ground. 69.5 % is an honest figure for 55 m cells
  against a 10 m map; grassland and wetland are the weak classes.
- Being within a distance of an epicentre or a track is nearness, not damage.
- A raster-level suitability overlay (`gc:operator/suitability-overlay`, with AHP weights) exists as a card, but no
  goal plans it from a sentence yet: siting questions are answered by zone.

The same knowledge is in the graph (*Knowledge services*): 15 entries on these methods, their principles and their
pitfalls, each with the operators that implement it, the checks that enforce it and its references (DOIs checked on
OpenAlex). The ten expert skills name the new goals and operators, so the chat and the model planner use them.

`npm run test:py` runs the operators on synthetic scenes with known answers (30 checks).

## Accounts, points and membership

- Accounts use scrypt-hashed passwords and an HttpOnly session cookie. Site roles: admin, reviewer, member. The
  first account of a new store is the administrator.
- Registration is open, by invitation or closed (*Administration → Registration*; `GH_REGISTRATION` before that).
  A recovery code is shown once at registration; an administrator can issue a one-time reset code.
- *Account* has four tabs: profile, security (password, sessions, recovery code, closing the account), membership
  and contributions. *Administration* has accounts, registration, GeoNode admission, the activity record and the
  system (version, store, backups).
- Runs, drafts and published workflows belong to a project; project roles are owner, editor and viewer.
- Submitting a card (after a successful sandbox pre-release on the compute node) puts it in the registry as
  *pending*. A reviewer other than the author approves it (public) or rejects it with a note (back to draft).

**Plans** set the limits of an account:

| | Free | Pro | Team |
|---|---|---|---|
| Runs per day | 50 | 500 | 3,000 |
| Storage | 1 GB | 20 GB | 100 GB |
| Upload size | 30 MB | 200 MB | 500 MB |
| Result retention | 30 days | 365 days | kept |
| Project members | 3 | 10 | 100 |
| GeoNodes of your own | 1 | 3 | 10 |

Pro and Team are not sold. They are redeemed with points (Pro 7 days: 400, Pro 30 days: 1,500, Team 30 days:
5,000), set by an administrator, or held by providing a GeoNode.

**Points** are not money and cannot be bought or transferred. They are earned: 100 on registering, 5 for a daily
check-in (20 more every seventh day in a row), 20 for the first successful run, 10 for a review decision, and for
contributions (below). Everything earned sets a **level** that adds to the plan's limits: Contributor (300 points:
+25 runs a day, +1 GB), Builder (1,500: +100, +5 GB), Steward (6,000: +300, +20 GB, +2 GeoNodes), Pioneer (20,000:
+1,000, +50 GB, +5 GeoNodes).

### What you get for providing a GeoCard or a GeoNode

For a **GeoCard** (data, an operator, a model, a skill, a workflow, knowledge):

- points when it is approved: data 50, operator 80, model 100, agent 80, skill 60, workflow 80, knowledge 40;
- 1 point each time another account's run uses it (at most 3 a day per user and card, 200 a day per owner);
- attribution: your name and organisation on the card, in every report and manifest that used it, and in case
  studies built on it;
- a reviewed place in the Marketplace, found by search in both languages and chosen by the planner on its contract;
- usage figures: who ran it how often, and with what outcome.

For a **GeoNode** (a computer of yours that serves data or computes):

- 200 points when it is admitted, 10 for every day it is healthy, 1 for every step it serves for others (at most
  300 a day per node);
- Pro membership for as long as the node stays admitted and healthy (a week's grace when it goes offline);
- runs that stay entirely on your own node do not count against your daily quota;
- your data stays under your policy: `open` (copies may go to where a step runs), `ask` (only with your recorded
  approval) or `stay` (never: the step comes to your node, and only figures per zone leave). The node enforces it;
- you can withdraw the node at any time: its cards leave the Marketplace, what it earned stays;
- the contributor board and the level perks above.

What it costs: a reviewer looks at each card, an administrator admits each node, and a card that fails its own
contract is refused.

## Provide a GeoNode

For a cloud provider, a company, an institute, a university or one person with a computer that has data or spare
computing power. A node is a folder; the kit turns it into a GeoNode and connects it to a hub.

```sh
python geonode/kit.py init  ./my-node --id my-lab     # the folder, with an example operator
# put GeoJSON, CSV (longitude/latitude columns) or GeoTIFF files into ./my-node/data and describe them in node.json
python geonode/kit.py check ./my-node                 # what the node would offer, and what is still wrong
python geonode/kit.py serve ./my-node --hub https://<hub> --node my-lab --token ghn_…
```

1. In GeoHarness: *Account → Contributions → My GeoNodes → New GeoNode*. It gives the node's id and a connect token,
   shown once.
2. `serve` connects. One GeoCard per data file that names a concept; one per Python function marked `@operator`.
3. *Ask for admission*. Until an administrator admits the node, its cards are yours alone to try.
4. Once admitted, the cards are public under your name, and the planner may choose them for anybody's task.

Things that make it easy:

- **Behind a router or a firewall**: `serve --relay`. Nothing listens for the outside; the node keeps one outgoing
  connection to the hub and work arrives through it (files up to `GH_RELAY_MAX_MB`). `serve` falls back to the relay
  by itself when the hub cannot reach the node.
- **Spare computing power**: with numpy, rasterio and shapely installed the node also carries the platform's own
  operators (`--no-carry` to decline). An admitted node then takes steps for others when the platform's node is
  busy or down, as long as it runs the same version of the operator library; the run records which node computed.
- **Data that must not leave**: `"policy": "stay"` on the file. Steps that read it run on your node.
- **No secrets in the folder you share**: the node key and the hub token are in `.geonexus/` (mode 0600).

`node scripts/community-scenario.mjs --api http://127.0.0.1:8787 --admin <admin> --admin-password-file <file>` plays
the whole story against a running installation (register, connect, admit, use by somebody else, relay, withdrawal:
50 checks). A step computed on somebody else's node is that provider's statement: the hub checks its contract and
plausibility and records the node and its library version, and it does not compute the result a second time.

## Deployment

`npm run build && npm start` serves the API and the built web app on one port, with this installation's GeoNodes
beside it; `npm run check` runs the typecheck, the tests and the operators' self-test. Settings, backups (a copy of
the store every day under *Administration → System*), what to keep and what to check before opening the site to
others are in [docs/deployment.md](docs/deployment.md); `.env.example` lists the settings. The repository has no
`LICENSE` file yet.

## Workspaces, reports and shared tasks

Full description: [docs/workspaces-and-collaboration.md](docs/workspaces-and-collaboration.md).

- **Workspaces.** A project keeps its work either in the **cloud** (a folder on the server) or **on your computer**. Both use the GeoNexus-SDK node layout (`data/`, `node/inventory.json`, `cards/`, `tasks/`, `reports/`).
  - A local folder is served by `python geonode/local.py serve <folder> --geoharness <url> --workspace ws_… --token …`. GeoHarness shows this command once.
  - Its files become cards that only you can see or run. Results are copied back into the folder.
- **Plans** (Free / Pro / Team) limit storage, workspaces, runs per day, parallel jobs, upload size and project size. An admin sets them; there are no payments.
- **Temporary GeoNodes** (`server/guests.ts`, `geonode/guest.py`): any node that keeps the GeoMCP protocol (health, JSON-RPC `geo.describe`, a `catalog.cards` skill, its own id) can be admitted to one project for 1 hour to 7 days by a project editor, with no registration; its cards are in that project's catalogue only and leave when its stay ends. A member can likewise let their own computer (a local workspace) take part in the project's tasks for a time; its files keep their movement policy. See `docs/workspaces-and-collaboration.md` §2a.
- **Runs survive a restart** (`server/jobs.ts`): a job cut off by a server restart continues by itself when the server is back (finished steps come from the step cache); the workbench follows it.
- **Movement control** (`server/movement.ts`, `geonode/inplace.py`): data never moves unless its policy allows it; the computation goes to the data instead (the SDK's CAFE model). Each data card is *stays*, *ask me first* or *may be copied*; files in a local workspace stay by default. A step that reads restricted data runs on the node that holds it (local nodes carry the platform's operators), and only figures per zone come back. Anything else needs the owner's recorded approval, asked for before the run. The local node enforces this itself. See `docs/workspaces-and-collaboration.md` §2; `scripts/movement-scenario.mjs` tests it end to end.
- **Reports** (`/api/runs/:id/report?format=html|md|json`) credit each node with its steps, time and share, list every move between nodes with its policy and the reason it was allowed (and the data that did not move), and cite every card used. Local data is cited as private. Each result carries what the workbench's **Story** panel shows (`server/report-figures.ts`, drawn as SVG with the dashboard's colours): the headline tiles, the story sentences, the map (north arrow, scale bar, legend), period maps on a shared scale, the ranking, trend, change or criteria charts, and a table of every zone (up to 300 rows, numbers right-aligned). The HTML has a *Print / save as PDF* bar; Markdown embeds the figures as SVG data URIs. Board and workspace reports include them too.
- **Navigation.** *Runs & acceptance* is in the workbench chat: the ✓ button over the conversation (with the number of runs to accept) and the acceptance on each result card; the run page leads back to the workbench. *Register* opens from the Marketplace; it walks through the four levels of a GeoCard (found in search → callable on a GeoNode → planned automatically → results can be verified) with contract checks, the publish steps (draft → sandbox pre-release → submit) and the JSON preview beside the form.
- **Publish as data.** A result becomes a data card that keeps its provenance, goes through review, and is exported as an SDK GeoCard (`/api/cards/:id/geocard`): GeoCard 1.1 (ISO 19115 blocks, port and band semantics, vertical extent) with the installed SDK 1.2.0; `?version=1.0` for readers on SDK 1.1.x. `/api/cards/:id/iso19115` gives the same card as an ISO 19115-3 XML record.
- **Project → task.** A project is a body of work made of tasks. A task starts as a *chat*: one session, one question, explored or answered by one person. A new question asked where a result already stands is offered its own session (*Open as a new task*), so results of different tasks stay apart; follow-ups and variations stay in the session. When a task grows (four or more countries analysed below country level, many years, several questions, a long plan), the workbench says why and offers *Turn into project work*: the task and its plan become a team task, split the way its scope suggests (one part per country or per year). A work-sized task is not run automatically.
- **Several results in one session.** After more than one round a session holds several results. A switcher in the results pane and on the map steps through them (map, results and report follow), and *Report · n results* opens one report holding all of them in order (`GET /api/conversations/:id/report`).
- **TaskSpec** also records what kind of question the task is (`intent.ask`: show, measure, rank, compare, change, relate, find) and whether it is still being explored (`intent.phase`), where it stands in its session (`relation`), how large it is and how to cut it (`scope`), and the country its area lies in (`area.value.iso3`). After either reader (rules or model) the same checks run (`server/planner/understand.ts`): a rate, a year or a top-N in the message that the task lost is listed on the task card. Several countries named together are one area.
- **Project & team** has the tabs *Tasks*, *Members*, *Workspaces*, *Settings* and *All projects*. *Tasks* lists every task of the project (chats and team tasks) and holds the *Team board*, the one place team tasks are managed. The project box in the top bar only switches project; the + beside it starts a new project. **Team tasks** are how a team works on one task, shown as steps (plan → split → claim & run → accept → merge → report) with the next one spelled out:
  - split it by year, place, parameter or by hand;
  - claim parts and pick worker nodes and a coordinator node;
  - run, follow progress and talk in the thread;
  - accept runs and merge them into versioned results (series or union, with conflicts to resolve);
  - keep plan versions with a three-way merge.

## Data (study area: central Wuhan, bbox 114.2–114.4 E, 30.5–30.66 N)

| Card | Source | Licence |
|---|---|---|
| OSM bus stops, walking network | OpenStreetMap via Overpass | ODbL |
| District boundaries | geoBoundaries gbOpen CHN ADM3, clipped to the study area | ODbL |
| Population counts and density | WorldPop 2020 constrained, 100 m | CC BY 4.0 |
| Flood-season water anomaly | Sentinel-1 RTC (Planetary Computer): July 2026 median vs Jan–Mar 2026, minus JRC GSW permanent water | CC BY 4.0 |

`data/sources/wuhan/manifest.json` records endpoints, scene ids, dates, methods and checksums. The flood layer is a simple threshold method, not an official flood delineation; the uncertainty note says so in every run.

## GeoNode management

Under *Settings → GeoNodes*, admins can:

- check a node's health (latency and number of skills);
- disable a node, so it stays listed but is not used for planning or runs, and its cards show as offline;
- reload the cards a peer publishes;
- edit its organisation;
- remove a peer: its cards are withdrawn from the registry and the marketplace, and it can be restored later.

A node onboarded by URL that publishes `catalog.cards` (like GGPG) becomes a peer at once, and its cards go into the marketplace. Built-in nodes can be disabled but not removed.

## Not connected yet

- **OGE execution**: the catalogue is imported; running scripts needs an OGE account (*Settings → OGE*).
- **Moving data between nodes**: OGE operators read only OGE data. Uploading local or GGPG layers to OGE needs OGE's upload API, which requires an account.
