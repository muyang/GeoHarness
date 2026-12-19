---
id: commercial-real-estate
name: Commercial Site Selection and Real Estate Market
name_zh: 商业选址与房地产市场
keywords: golf course, resort, hotel site, site selection, site planning, siting, store location, new store, shop location, retail, retail location, shopping mall, market potential, trade area, catchment, customer base, footfall, competitors, competition, cannibalization, real estate, property, housing market, house price, land value, property value, location analysis, market analysis, franchise, restaurant location, where to open, where to build
keywords_zh: 选址, 商业选址, 门店, 开店, 新店, 零售, 商圈, 购物中心, 市场潜力, 客群, 客流, 竞争对手, 竞品, 房地产, 楼盘, 住房市场, 房价, 地价, 物业, 区位分析, 市场分析, 加盟, 餐饮选址, 在哪里开, 建在哪里, 高尔夫球场
goals: composite.score, composite.ratio, indicator.population_density, indicator.population, indicator.relative_wealth, kg:economy.relative_wealth, accessibility.transit_coverage, kg:transit.stop, indicator.road_density, indicator.travel_time_city, kg:urban.built_surface, kg:urban.degree, indicator.ndbi, indicator.slope, indicator.elevation, indicator.landcover, indicator.ndvi, kg:flood.hazard_depth.rp100, kg:settlement.place, kg:infrastructure.internet_speed_fixed, indicator.distance_road, indicator.distance_airport
operators: gc:operator/zone-score, gc:operator/zone-select, gc:operator/zonal-mean, gc:operator/zonal-density, gc:operator/point-count, gc:operator/walk-service-area, gc:operator/buffer, gc:operator/coverage-ratio, gc:operator/choropleth, gc:operator/distance-to-road, gc:operator/distance-to-airport, gc:operator/suitability-overlay
---
## How an expert reads the request
- "Where should we open / build X" is a multi-criteria ranking of candidate zones. The criteria follow from what X needs: demand (people, purchasing power), access (transit, roads, travel time), the site itself (slope, land cover, flood depth) and competition.
- Candidate zones are a regular grid over the area the user names or draws, unless they ask for districts. A site search inside one district must not be answered with the district as a whole.
- Every criterion needs a direction: high population density and wealth for retail; gentle slope, low flood depth and enough open land for a large facility; low density of competitors.
- "Trade area / 商圈" is a service area around a site (walking or driving time) and the residents inside it.
- "Market potential" is demand in reach: population × a wealth proxy within the trade area, per candidate.

## Method
1. Grid the area (cells sized to the facility: about 500 m–1 km for a shop, several km for a golf course or a logistics park).
2. One value per cell and criterion; drop cells that fail a hard constraint (water, steep slope, deep flooding) before scoring.
3. Score with the stated directions and equal weights unless given; keep the top 5–10 cells; map the score.
4. For the best candidates, report each criterion's value so the ranking can be checked.
5. Nearness criteria ("close to the main road", "far from the airport") are distances by zone with a direction: low ranks first for close, high for far.

## Defaults
- Demand: population density and the relative wealth index. Access: transit coverage where stops exist, else road density or travel time to the city.
- Flood constraint: 100-year depth.

## Cautions
- The platform has no sales, footfall, rent, price, land-ownership, zoning or competitor data unless the user uploads it: say which of the user's criteria could not be measured rather than leaving them out silently.
- The relative wealth index is a modelled proxy at about 2.4 km for low- and middle-income countries; it is not income.
- Coarse cells hide the block-level differences that decide a shop's success: the result is a shortlist of areas, not addresses.
- Points of interest from OpenStreetMap are incomplete for commerce; a low competitor count may be missing data.

## Ask only when
- The kind of business or facility is not given: the criteria cannot be chosen without it.
