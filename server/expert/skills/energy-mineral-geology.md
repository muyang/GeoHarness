---
id: energy-mineral-geology
name: Energy, Mineral Resources and Geological Exploration
name_zh: 能源矿产与地质勘查
keywords: energy, power plant, power plants, electricity, electrification, grid, transmission, renewable, solar, photovoltaic, pv, solar farm, wind farm, wind power, wind energy, hydropower, energy potential, energy mix, energy transition, coal, oil, gas, pipeline, mineral, minerals, mining, mine, ore, geology, geological, exploration, prospecting, lithology, fault, geothermal, carbon intensity, solar siting, wind siting, grid connection, distance to grid
keywords_zh: 能源, 电厂, 电站, 电力, 通电, 电网, 输电, 可再生, 太阳能, 光伏, 光伏电站, 风电, 风电场, 风能, 水电, 资源潜力, 能源结构, 能源转型, 煤炭, 石油, 天然气, 管道, 矿产, 矿业, 采矿, 矿山, 矿石, 地质, 勘查, 勘探, 找矿, 岩性, 断层, 地热, 碳强度, 光伏选址, 风电选址, 并网, 接入电网
goals: indicator.solar, indicator.wind, kg:climate.solar_radiation.normal, kg:climate.wind_speed.normal, indicator.power_plants, indicator.electricity, kg:infrastructure.rural_electricity, kg:energy.renewable_share, kg:energy.renewable_electricity_share, kg:energy.solar_share_elec, kg:energy.wind_share_elec, kg:energy.hydro_share_elec, kg:energy.coal_share_elec, kg:energy.electricity_generation, kg:energy.primary_consumption, kg:energy.use_per_capita, kg:energy.grid_carbon_intensity, kg:energy.oil_production, kg:energy.gas_production, kg:energy.coal_production, kg:economy.mineral_rents, kg:economy.oil_rents, kg:economy.resource_rents, indicator.slope, indicator.elevation, indicator.landcover, indicator.road_density, indicator.population_density, indicator.earthquakes, kg:hazard.volcano, composite.score, indicator.distance_power_plant, indicator.distance_road
operators: gc:operator/zone-score, gc:operator/zone-select, gc:operator/zonal-mean, gc:operator/class-share, gc:operator/point-count, gc:operator/buffer, gc:operator/line-density, gc:operator/choropleth, gc:operator/distance-to-power-plant, gc:operator/distance-to-road, gc:operator/suitability-overlay
---
## How an expert reads the request
- "Where to build a solar / wind farm" is site suitability: the resource (solar radiation, wind speed) high, slope low, land cover open (bare, grass, sparse shrub; not forest, water, cropland of high value or built-up), close to roads and to demand, outside hazards.
- "Potential / 资源潜力" is the resource itself per zone (a mean), sometimes times the suitable area; "energy mix" and "transition" are country statistics by source and year.
- "Energy access" is electrification: a country table, or power plants and population per zone as a proxy below country level.
- Mineral and geological exploration needs geological maps, geophysics and geochemistry, which the platform does not hold. What it can give is context: terrain, land cover, access, seismicity, volcanoes, and country-level resource rents and production.

## Method
1. Resource per zone: zonal mean of radiation or wind speed (long-term normal).
2. Constraints first: exclude cells by land-cover class and slope (above about 5° for utility solar, above about 15° for wind), then score the rest.
3. Add access (road density or distance to roads) and demand (population density) with stated directions.
4. Country comparisons: the statistic by country and year; a trend needs the same series over years.
5. Siting a solar or wind farm: resource high, slope low, distance to the grid (power plants, roads) low, each a criterion with its direction; protected land and water are exclusions. Distances are straight-line means over the zone.

## Defaults
- Zones: a grid over the province or box for siting; countries for mix and access comparisons.
- Solar and wind: 1970–2000 normals at about 1–9 km unless a year is asked.

## Cautions
- Climatological wind speed near the ground is not hub-height wind and misses local terrain effects: a screening value only, never a yield estimate.
- Radiation normals are not PV output: no panel, tilt, temperature or loss model is applied.
- There is no transmission-grid, substation, land-tenure, protected-area or permitting layer unless uploaded; say that grid distance was not considered.
- Power-plant points give location and fuel, with capacity only where the source has it.
- Do not infer mineral prospectivity from terrain or imagery alone.

## Ask only when
- The technology (solar, wind, hydro) is not named and "energy site" could mean any of them.
