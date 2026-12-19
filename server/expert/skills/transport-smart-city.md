---
id: transport-smart-city
name: Transportation, Logistics and Smart Cities
name_zh: 交通物流与智慧城市
keywords: transport, transportation, traffic, road network, road density, public transport, public transit, transit, bus stop, bus, metro, subway, station, walking distance, service area, catchment area, coverage of stops, accessibility, travel time, isochrone, commuting, connectivity, logistics, warehouse, freight, port, airport, rail, railway, last mile, smart city, urban mobility, urbanisation, urbanization, built-up, 15-minute city, distance to road, distance to railway, distance to airport, distance to port
keywords_zh: 交通, 路网, 道路密度, 公共交通, 公交, 公交站, 地铁, 站点, 步行距离, 服务范围, 站点覆盖, 可达性, 通行时间, 等时圈, 通勤, 连通性, 物流, 仓储, 货运, 港口, 机场, 铁路, 最后一公里, 智慧城市, 城市交通, 城镇化, 建成区, 15分钟生活圈, 十五分钟, 到道路的距离, 到铁路的距离, 到机场的距离, 到港口的距离
goals: accessibility.transit_coverage, indicator.road_density, indicator.rural_access, indicator.travel_time_city, indicator.travel_time_healthcare, kg:transit.stop, kg:transport.road, kg:transport.railway, indicator.airports, indicator.ports, kg:transport.airport_major, indicator.logistics_sites, indicator.industrial_sites, indicator.logistics, kg:transport.container_traffic, kg:transport.air_freight, kg:transport.rail_length, indicator.population_density, indicator.urban_population_share, kg:urban.built_surface, kg:urban.degree, kg:accessibility.friction, kg:infrastructure.internet_speed_fixed, kg:infrastructure.internet_speed_mobile, composite.score, composite.ratio, indicator.distance_road, indicator.distance_railway, indicator.distance_airport, indicator.distance_port
operators: gc:operator/walk-service-area, gc:operator/buffer, gc:operator/coverage-ratio, gc:operator/line-density, gc:operator/point-count, gc:operator/access-share, gc:operator/two-step-fca, gc:operator/zone-score, gc:operator/choropleth, gc:operator/distance-to-road, gc:operator/distance-to-railway, gc:operator/distance-to-airport, gc:operator/distance-to-port
---
## How an expert reads the request
- "Coverage of public transport" means the share of residents within walking distance of a stop: a service area around stops, overlaid with population, per zone. It is not the number of stops.
- "Accessibility" needs three things: from where (residents), to what (stops, hospitals, cities, jobs) and by what cost (walking minutes on the network, or travel time on a friction surface). Name all three.
- "Road density" is road length per km² of the zone; "connectivity" at country level is the rural access or logistics index.
- Logistics questions are about places (ports, airports, warehouses, industrial sites) and the population or industry they serve: counts per zone, or a ranking of zones by several of them.
- "Smart city" is a label, not an indicator: read the concrete thing asked (mobility, services within reach, connectivity) and say how it was read.

## Method
1. Stops or facilities for the area; service area by network walking time where a walk network exists, otherwise a straight-line buffer (stated as weaker).
2. Overlay with gridded population; covered people divided by all people in the zone.
3. Density: length or count per zone area in a projected CRS.
4. Regional travel time: zonal mean (or population-weighted share under a threshold) of the travel-time surface.
5. Nearness to infrastructure as a criterion: the mean straight-line distance from the places of a zone to the nearest road, railway, airport or port.

## Defaults
- Walking: 10 minutes (about 800 m) to a bus stop, 15 minutes to a rail station, unless given.
- Zones: districts or sub-districts of the city; a grid inside one district.

## Cautions
- Stops and the walk network come from OpenStreetMap, fetched for one city-sized area per request (the study city has curated copies). Completeness varies by city: a low value may be missing data, not poor service. A whole metropolitan region is too large for one request: narrow the area or work district by district.
- A buffer ignores rivers, railways and missing crossings: it overstates coverage against a network service area.
- Stops say nothing about frequency or capacity; there are no timetables (GTFS), traffic flows or travel-demand data on the platform.
- Global travel-time surfaces are about 1 km and describe 2015–2019 roads: regional, not street-level.

## Ask only when
- The destination or the mode is open and changes the answer ("accessibility" with no "to what").
