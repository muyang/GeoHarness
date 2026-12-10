import { harvestSnapshot, type HarvestEntry } from './peers.ts';
import { allConcepts } from './store.ts';

/**
 * Resource directory: where to get data the market does not have yet. A curated list of open data sources (landing
 * pages), keyed by GeoKG concept. When a plan finds no card for a concept, the agent searches this list first, then
 * asks the language model, then asks the user to upload data that meets the requirement.
 *
 * Entries point at the source's own page; nothing is downloaded from here. `access` says what getting it needs.
 * Entries of a peer's data list (GGPGNode downloads them in the background) are added with `access: 'node'`: those
 * the agent can fetch for the task on request, so the user can tick them in the conversation.
 */
export interface Resource {
  id: string;
  name: string;
  provider: string;
  url: string;
  /** GeoKG concepts it provides (a broader concept covers its narrower ones). */
  concepts: string[];
  coverage: string;
  formats: string;
  license: string;
  access: 'open' | 'registration' | 'api-key' | 'node';
  note?: string;
  /** For a data-list entry on a peer: where it stands there. */
  node?: { id: string; entry: string; card: string; state: HarvestEntry['state']; pct: number | null; error?: string | null; position?: number | null; name_zh?: string; tiles?: string };
}
export type DirMatch = 'exact' | 'narrower' | 'broader' | 'related' | 'keyword';

const KIND: Record<string, string> = { table: 'country table', raster: 'GeoTIFF grid', months: 'monthly grids', tiles: 'GeoTIFF tiles', geojson: 'GeoJSON', shp: 'Shapefile', csvpoints: 'CSV points' };
/** Data-list entries of the peers, as directory entries. */
export function nodeResources(): Resource[] {
  return harvestSnapshot().entries.filter((e) => e.state !== 'skipped').map((e) => ({
    id: `node:${e.node}:${e.id}`, name: e.name_en, provider: e.provider, url: e.home, concepts: [e.semantic],
    coverage: e.kind === 'table' ? 'All countries with a value' : 'Global', formats: `${KIND[e.kind] ?? e.kind}, served clipped by node ${e.node}`,
    license: e.license, access: 'node' as const,
    node: { id: e.node, entry: e.id, card: e.card, state: e.state, pct: e.bytes && e.total ? Math.round((100 * e.bytes) / e.total) : null, error: e.error, position: e.position, name_zh: e.name_zh,
      tiles: e.tiles_total ? `${e.tiles_done ?? 0}/${e.tiles_total}` : undefined },
  }));
}

const OSM = ['transit.stop', 'network.walk', 'network.road', 'transport.road', 'transport.railway', 'facility', 'facility.hospital', 'facility.school', 'water.surface', 'industry.site', 'supplychain.logistics_site', 'settlement.place', 'admin.boundary'];

export const RESOURCES: Resource[] = [
  { id: 'geofabrik', name: 'OpenStreetMap extracts (Geofabrik)', provider: 'Geofabrik', url: 'https://download.geofabrik.de', concepts: OSM, coverage: 'World, by continent / country / region', formats: 'Shapefile, PBF', license: 'ODbL-1.0', access: 'open', note: 'Filter the layer you need (e.g. bus stops: highway=bus_stop) and export GeoJSON in a GIS.' },
  { id: 'overpass-turbo', name: 'Overpass turbo (OpenStreetMap query)', provider: 'OpenStreetMap community', url: 'https://overpass-turbo.eu', concepts: OSM, coverage: 'World (keep queries to a city or region)', formats: 'GeoJSON export', license: 'ODbL-1.0', access: 'open', note: 'Query a tag over an area and export GeoJSON, then upload it here.' },
  { id: 'overture', name: 'Overture Maps', provider: 'Overture Maps Foundation', url: 'https://overturemaps.org', concepts: ['facility', 'transport.road', 'admin.boundary', 'settlement.place', 'builtup.ndbi'], coverage: 'World', formats: 'GeoParquet', license: 'ODbL / CDLA (by theme)', access: 'open' },
  { id: 'mobilitydatabase', name: 'Mobility Database (GTFS feeds)', provider: 'MobilityData', url: 'https://mobilitydatabase.org', concepts: ['transit.stop', 'accessibility.transit_coverage'], coverage: 'Cities worldwide with published transit feeds', formats: 'GTFS (stops.txt has lon/lat)', license: 'By feed', access: 'open', note: 'stops.txt can be uploaded as CSV (stop_lon / stop_lat columns).' },
  { id: 'transitland', name: 'Transitland', provider: 'Interline', url: 'https://www.transit.land', concepts: ['transit.stop'], coverage: 'Cities worldwide with published transit feeds', formats: 'GTFS, API', license: 'By feed', access: 'open', note: 'Browsing is open; the API needs a key.' },
  { id: 'worldpop', name: 'WorldPop', provider: 'University of Southampton', url: 'https://hub.worldpop.org', concepts: ['population.count', 'population.density'], coverage: 'All countries, 100 m and 1 km, 2000–2020+', formats: 'GeoTIFF', license: 'CC-BY-4.0', access: 'open' },
  { id: 'ghsl', name: 'Global Human Settlement Layer (GHS-POP, GHS-BUILT, GHS-SMOD)', provider: 'European Commission JRC', url: 'https://human-settlement.emergency.copernicus.eu', concepts: ['population.count', 'settlement.place', 'builtup.ndbi'], coverage: 'Global, 1975–2030 in 5-year steps', formats: 'GeoTIFF', license: 'CC-BY-4.0', access: 'open' },
  { id: 'hdx', name: 'Humanitarian Data Exchange (HDX)', provider: 'UN OCHA', url: 'https://data.humdata.org', concepts: ['admin.boundary', 'population.count', 'facility', 'facility.hospital', 'facility.school', 'hazard', 'hazard.extent', 'health'], coverage: 'Countries with humanitarian operations, and more', formats: 'Shapefile, GeoJSON, CSV', license: 'By dataset', access: 'open', note: 'Common operational datasets: boundaries and population per country.' },
  { id: 'geoboundaries', name: 'geoBoundaries', provider: 'William & Mary geoLab', url: 'https://www.geoboundaries.org', concepts: ['admin.boundary', 'admin.boundary.l0', 'admin.boundary.l1', 'admin.boundary.l2', 'admin.boundary.l3'], coverage: 'All countries, ADM0–ADM5 where released', formats: 'GeoJSON, Shapefile', license: 'CC-BY-4.0 (gbOpen)', access: 'open' },
  { id: 'gadm', name: 'GADM', provider: 'GADM project', url: 'https://gadm.org', concepts: ['admin.boundary', 'admin.boundary.l0', 'admin.boundary.l1', 'admin.boundary.l2', 'admin.boundary.l3'], coverage: 'All countries', formats: 'GeoPackage, Shapefile, GeoJSON', license: 'Free for academic and non-commercial use', access: 'open', note: 'Not for commercial use without permission.' },
  { id: 'naturalearth', name: 'Natural Earth', provider: 'Natural Earth', url: 'https://www.naturalearthdata.com', concepts: ['admin.boundary.l0', 'admin.boundary.l1', 'water.surface', 'transport.road', 'transport.railway', 'transport.port', 'settlement.place'], coverage: 'World, 1:10m–1:110m', formats: 'Shapefile, GeoPackage', license: 'Public domain', access: 'open' },
  { id: 'jrc-gsw', name: 'JRC Global Surface Water', provider: 'European Commission JRC', url: 'https://global-surface-water.appspot.com', concepts: ['water.surface', 'flood.extent'], coverage: 'Global, 1984–2021, 30 m', formats: 'GeoTIFF', license: 'Copernicus open licence', access: 'open', note: 'Occurrence, seasonality and change of surface water.' },
  { id: 'hydrosheds', name: 'HydroSHEDS (HydroRIVERS, HydroLAKES, HydroBASINS)', provider: 'WWF', url: 'https://www.hydrosheds.org', concepts: ['water.surface'], coverage: 'Global', formats: 'Shapefile, GeoTIFF', license: 'Free (HydroSHEDS licence)', access: 'open' },
  { id: 'gfd', name: 'Global Flood Database', provider: 'Cloud to Street / Tellman et al.', url: 'https://global-flood-database.cloudtostreet.ai', concepts: ['flood.extent', 'hazard.extent'], coverage: '913 flood events 2000–2018', formats: 'GeoTIFF (also in Google Earth Engine)', license: 'CC-BY-NC-4.0', access: 'open' },
  { id: 'cems', name: 'Copernicus Emergency Management Service (rapid mapping)', provider: 'European Commission', url: 'https://emergency.copernicus.eu', concepts: ['flood.extent', 'hazard.extent'], coverage: 'Activations worldwide', formats: 'Shapefile, GeoJSON, PDF maps', license: 'Copernicus open licence', access: 'open' },
  { id: 'aqueduct', name: 'Aqueduct (floods, water risk)', provider: 'World Resources Institute', url: 'https://www.wri.org/aqueduct', concepts: ['flood.exposure', 'hazard.extent', 'hazard'], coverage: 'Global', formats: 'GeoTIFF, Shapefile', license: 'CC-BY-4.0', access: 'open' },
  { id: 'glofas', name: 'Global Flood Awareness System (GloFAS)', provider: 'Copernicus EMS', url: 'https://global-flood.emergency.copernicus.eu', concepts: ['forecast.probabilistic', 'hazard'], coverage: 'Global river network', formats: 'NetCDF / GRIB', license: 'Copernicus open licence', access: 'registration' },
  { id: 'gdacs', name: 'GDACS (disaster alerts)', provider: 'UN / European Commission', url: 'https://www.gdacs.org', concepts: ['hazard', 'hazard.extent', 'hazard.earthquake'], coverage: 'Global, current and past events', formats: 'GeoJSON, KML, RSS', license: 'Open', access: 'open' },
  { id: 'usgs-eq', name: 'USGS Earthquake Catalog', provider: 'USGS', url: 'https://earthquake.usgs.gov/earthquakes/search/', concepts: ['hazard.earthquake'], coverage: 'Global, 1900–now', formats: 'GeoJSON, CSV', license: 'Public domain', access: 'open' },
  { id: 'firms', name: 'NASA FIRMS (active fires)', provider: 'NASA', url: 'https://firms.modaps.eosdis.nasa.gov', concepts: ['hazard'], coverage: 'Global, near real time', formats: 'CSV, Shapefile, KML', license: 'Open', access: 'open' },
  { id: 'copernicus-dataspace', name: 'Copernicus Data Space (Sentinel-1/2, Copernicus DEM)', provider: 'European Space Agency', url: 'https://dataspace.copernicus.eu', concepts: ['imagery.optical', 'imagery.reflectance', 'terrain.elevation', 'flood.extent'], coverage: 'Global', formats: 'SAFE, GeoTIFF, COG', license: 'Copernicus open licence', access: 'registration' },
  { id: 'earthdata', name: 'NASA Earthdata (MODIS, SRTM, VIIRS …)', provider: 'NASA', url: 'https://www.earthdata.nasa.gov', concepts: ['terrain.elevation', 'vegetation.ndvi', 'temperature.surface', 'imagery.reflectance', 'vegetation.npp'], coverage: 'Global', formats: 'HDF, GeoTIFF, NetCDF', license: 'Open', access: 'registration' },
  { id: 'earthexplorer', name: 'USGS EarthExplorer (Landsat)', provider: 'USGS', url: 'https://earthexplorer.usgs.gov', concepts: ['imagery.optical', 'imagery.reflectance'], coverage: 'Global, 1972–now', formats: 'GeoTIFF', license: 'Public domain', access: 'registration' },
  { id: 'opentopography', name: 'OpenTopography', provider: 'OpenTopography', url: 'https://opentopography.org', concepts: ['terrain.elevation'], coverage: 'Global DEMs and lidar', formats: 'GeoTIFF', license: 'By dataset', access: 'registration' },
  { id: 'worldcover', name: 'ESA WorldCover', provider: 'European Space Agency', url: 'https://esa-worldcover.org', concepts: ['landcover.class'], coverage: 'Global, 10 m, 2020 and 2021', formats: 'GeoTIFF', license: 'CC-BY-4.0', access: 'open' },
  { id: 'gfw', name: 'Global Forest Watch', provider: 'World Resources Institute', url: 'https://www.globalforestwatch.org', concepts: ['landcover.forest_loss', 'environment.forest_area_share'], coverage: 'Global', formats: 'GeoTIFF, Shapefile, CSV', license: 'CC-BY-4.0', access: 'open' },
  { id: 'protectedplanet', name: 'Protected Planet (WDPA)', provider: 'UNEP-WCMC / IUCN', url: 'https://www.protectedplanet.net', concepts: ['environment'], coverage: 'Global protected areas', formats: 'Shapefile, GeoPackage, CSV', license: 'Non-commercial (WDPA terms)', access: 'open' },
  { id: 'chirps', name: 'CHIRPS rainfall', provider: 'UC Santa Barbara Climate Hazards Center', url: 'https://www.chc.ucsb.edu/data/chirps', concepts: ['climate.precipitation'], coverage: '50°S–50°N, 1981–now', formats: 'GeoTIFF, NetCDF', license: 'Public domain', access: 'open' },
  { id: 'era5', name: 'ERA5 reanalysis (Climate Data Store)', provider: 'ECMWF / Copernicus', url: 'https://cds.climate.copernicus.eu', concepts: ['climate.temperature', 'climate.precipitation', 'climate.wind_speed', 'climate.humidity', 'climate.solar_radiation'], coverage: 'Global, 1940–now', formats: 'NetCDF, GRIB', license: 'Copernicus open licence', access: 'registration' },
  { id: 'worldclim', name: 'WorldClim', provider: 'WorldClim', url: 'https://www.worldclim.org', concepts: ['climate.temperature', 'climate.precipitation', 'climate.wind_speed', 'climate.solar_radiation'], coverage: 'Global climate normals and projections', formats: 'GeoTIFF', license: 'Free for research', access: 'open' },
  { id: 'nasa-power', name: 'NASA POWER', provider: 'NASA', url: 'https://power.larc.nasa.gov', concepts: ['climate.temperature', 'climate.solar_radiation', 'climate.wind_speed', 'climate.humidity', 'climate.precipitation'], coverage: 'Global, 1981–now', formats: 'CSV, JSON, NetCDF', license: 'Open', access: 'open' },
  { id: 'noaa-ncei', name: 'NOAA NCEI (ERSST, climate data)', provider: 'NOAA', url: 'https://www.ncei.noaa.gov', concepts: ['ocean.sst', 'climate.temperature', 'climate.precipitation'], coverage: 'Global', formats: 'NetCDF, CSV', license: 'Public domain', access: 'open' },
  { id: 'cmems', name: 'Copernicus Marine Service', provider: 'Mercator Ocean', url: 'https://marine.copernicus.eu', concepts: ['ocean', 'ocean.sst'], coverage: 'Global ocean', formats: 'NetCDF', license: 'Copernicus open licence', access: 'registration' },
  { id: 'wb-data', name: 'World Bank Open Data', provider: 'World Bank', url: 'https://data.worldbank.org', concepts: ['economy', 'health', 'energy', 'environment', 'industry', 'agriculture', 'supplychain', 'population.total', 'urban.population_share'], coverage: 'All countries, 1960–now', formats: 'CSV, API', license: 'CC-BY-4.0', access: 'open' },
  { id: 'faostat', name: 'FAOSTAT', provider: 'FAO', url: 'https://www.fao.org/faostat', concepts: ['agriculture', 'agriculture.production', 'crop.yield_panel'], coverage: 'All countries, 1961–now', formats: 'CSV', license: 'CC-BY-4.0', access: 'open' },
  { id: 'who-gho', name: 'WHO Global Health Observatory', provider: 'World Health Organization', url: 'https://www.who.int/data/gho', concepts: ['health'], coverage: 'All countries', formats: 'CSV, API', license: 'CC-BY-NC-SA-3.0 IGO', access: 'open' },
  { id: 'healthsites', name: 'healthsites.io', provider: 'Global Healthsites Mapping Project', url: 'https://healthsites.io', concepts: ['facility.hospital', 'facility'], coverage: 'World', formats: 'Shapefile, GeoJSON, CSV', license: 'ODbL-1.0', access: 'registration' },
  { id: 'openaq', name: 'OpenAQ', provider: 'OpenAQ', url: 'https://openaq.org', concepts: ['environment.pm25'], coverage: 'Monitoring stations worldwide', formats: 'CSV, API', license: 'By source (mostly open)', access: 'api-key' },
  { id: 'gppd', name: 'Global Power Plant Database', provider: 'World Resources Institute', url: 'https://datasets.wri.org/dataset/globalpowerplantdatabase', concepts: ['industry.power_plant', 'energy'], coverage: 'World (2021 release)', formats: 'CSV', license: 'CC-BY-4.0', access: 'open' },
  { id: 'ourairports', name: 'OurAirports', provider: 'OurAirports', url: 'https://ourairports.com/data/', concepts: ['transport.airport'], coverage: 'World', formats: 'CSV (lon/lat)', license: 'Public domain', access: 'open' },
  { id: 'wpi', name: 'World Port Index', provider: 'US National Geospatial-Intelligence Agency', url: 'https://msi.nga.mil/Publications/WPI', concepts: ['transport.port'], coverage: 'World', formats: 'CSV, Shapefile', license: 'Public domain', access: 'open' },
  { id: 'grip', name: 'GRIP global roads', provider: 'PBL Netherlands', url: 'https://www.globio.info/download-grip-dataset', concepts: ['transport.road', 'network.road'], coverage: 'World', formats: 'Shapefile, GeoTIFF density', license: 'Open (cite)', access: 'open' },
  { id: 'ms-buildings', name: 'Microsoft Global ML Building Footprints', provider: 'Microsoft', url: 'https://github.com/microsoft/GlobalMLBuildingFootprints', concepts: ['builtup.ndbi'], coverage: 'Most countries', formats: 'GeoJSONL', license: 'ODbL-1.0', access: 'open' },
  { id: 'google-buildings', name: 'Google Open Buildings', provider: 'Google Research', url: 'https://sites.research.google/open-buildings/', concepts: ['builtup.ndbi'], coverage: 'Africa, South and Southeast Asia, Latin America', formats: 'CSV (WKT)', license: 'CC-BY-4.0 / ODbL', access: 'open' },
  { id: 'viirs-vnl', name: 'VIIRS night-time lights', provider: 'Earth Observation Group, Colorado School of Mines', url: 'https://eogdata.mines.edu/products/vnl/', concepts: ['economy'], coverage: 'Global, 2012–now', formats: 'GeoTIFF', license: 'CC-BY-4.0', access: 'registration' },
];

/** Broader concepts of an id by its dotted path (water.surface → water). */
const parents = (id: string) => id.split('.').map((_, i, a) => a.slice(0, i + 1).join('.')).slice(0, -1);

/**
 * Sources for a concept, best first: exact concept, then sources of a narrower concept (they provide part of it),
 * then of a broader one (they may hold it among other things), then related ones (GeoKG `related`, e.g. a flood hazard
 * map for a flood extent). Within each, data the node can fetch comes before links. `q` adds a keyword match.
 */
export function findResources(o: { concept?: string; q?: string; limit?: number; nodes?: boolean }): (Resource & { match: DirMatch })[] {
  type Hit = Resource & { match: DirMatch; score: number };
  const hits = new Map<string, Hit>();
  const add = (r: Resource, match: DirMatch, score: number) => { const h = hits.get(r.id); if (!h || score < h.score) hits.set(r.id, { ...r, match, score }); };
  const all = [...(o.nodes === false ? [] : nodeResources()), ...RESOURCES];
  const c = o.concept?.trim();
  const kgs = allConcepts();
  const kgOf = (id: string) => kgs.find((x) => x.id === id);
  if (c) {
    const kg = kgOf(c);
    const broader = new Set([...parents(c), ...(kg?.broader ?? [])]);
    const direct = new Set(kg?.related ?? []);
    for (const r of all) {
      for (const x of r.concepts) {
        const k = kgOf(x);
        if (x === c) add(r, 'exact', 0);
        else if (x.startsWith(`${c}.`)) add(r, 'narrower', 1);
        else if (broader.has(x)) add(r, 'broader', 2);
        // related to the concept itself or to its immediate parent (flood.hazard_depth.rp100 → flood.hazard_depth) …
        else if (direct.has(x) || (k?.related ?? []).includes(c) || (kgOf(parents(x).at(-1) ?? '')?.related ?? []).includes(c)) add(r, 'related', 3);
        // … before data related only through a wider concept (a lake layer, via surface water)
        else if ([...parents(x), ...(k?.broader ?? [])].some((b) => (kgOf(b)?.related ?? []).includes(c))) add(r, 'related', 4);
      }
    }
  }
  const words = (o.q ?? '').toLowerCase().split(/[\s,;]+/).filter((w) => w.length >= 3);
  if (words.length) for (const r of all) if (words.some((w) => `${r.name} ${r.node?.name_zh ?? ''} ${r.provider} ${r.note ?? ''} ${r.concepts.join(' ')}`.toLowerCase().includes(w))) add(r, 'keyword', 5);
  // Data a node can fetch keeps its own slots (best first, ready first), so links never crowd it out, and vice versa.
  const order = (a: Hit, b: Hit) => a.score - b.score || (a.node?.state === 'ready' ? 0 : 1) - (b.node?.state === 'ready' ? 0 : 1) || a.name.localeCompare(b.name);
  const limit = o.limit ?? 6;
  const nodes = [...hits.values()].filter((h) => h.node).sort(order).slice(0, Math.max(2, Math.ceil(limit / 2)));
  const links = [...hits.values()].filter((h) => !h.node).sort(order).slice(0, limit - Math.min(nodes.length, Math.ceil(limit / 2)));
  return [...nodes, ...links].sort(order).map(({ score: _s, ...h }) => h);
}
