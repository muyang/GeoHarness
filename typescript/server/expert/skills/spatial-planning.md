---
id: spatial-planning
name: Territorial Spatial Planning and Land Management
name_zh: 国土空间规划与土地管理
keywords: spatial planning, land use plan, land-use plan, zoning, land management, land suitability, suitability, urban growth boundary, urban expansion, urban sprawl, built-up expansion, development intensity, ecological red line, redline, basic farmland, cultivated land protection, carrying capacity, land consolidation, master plan, land supply, construction land, built-up area change, urban growth, land suitability evaluation, site suitability, weighted overlay, ahp
keywords_zh: 国土空间, 空间规划, 土地利用, 用地, 土地管理, 适宜性, 双评价, 三区三线, 生态红线, 永久基本农田, 耕地保护, 城镇开发边界, 城市扩张, 开发强度, 承载力, 建设用地, 土地整治, 总体规划, 控规, 选址论证, 建成区变化, 建设用地扩张, 城市增长, 适宜性评价, 加权叠加, 层次分析法
goals: composite.score, composite.change, indicator.landcover, kg:landcover.class, kg:urban.built_surface, kg:urban.degree, kg:urban.area, indicator.ndbi, indicator.slope, indicator.elevation, indicator.population_density, indicator.population, indicator.road_density, indicator.urban_population_share, kg:water.occurrence, kg:flood.hazard_depth.rp100, kg:land.degradation, indicator.ndvi, indicator.builtup_extent, indicator.landcover_classified, indicator.distance_road, indicator.distance_railway
operators: gc:operator/zone-score, gc:operator/zone-select, gc:operator/class-share, gc:operator/zonal-mean, gc:operator/zone-change, gc:operator/buffer, gc:operator/choropleth, gc:operator/builtup-extent, gc:operator/builtup-share, gc:operator/extent-change, gc:operator/landcover-classification, gc:operator/suitability-overlay, gc:operator/distance-to-road, gc:operator/distance-to-railway
---
## How an expert reads the request
- "Suitable / 适宜" land means a multi-criteria evaluation: several factors, each with a direction (gentle slope, low flood depth, near roads, away from protected or water areas), combined into one score per zone. It is never a single indicator.
- "Expansion / 扩张", "encroachment / 侵占" and "loss of farmland" are change questions: the same land-cover or built-up layer at two dates.
- "Carrying capacity / 承载力" and "development intensity / 开发强度" are ratios: built-up area or population over the land that can be built on.
- Constraints (ecological red line, permanent basic farmland, water bodies, steep slopes) exclude land outright; factors only rank what is left. Keep the two apart.

## Method
1. Fix the zones first: administrative units for reporting, a regular grid when the user wants candidate sites inside one area.
2. One value per zone for every factor (zonal mean for continuous rasters, class share for land cover, density for roads and population).
3. State each factor's direction and weight; equal weights unless the user gives others, and say so.
4. Score, then keep the top zones or the zones above a threshold; map the score, not the inputs.
5. For change: same source, same classification and same zones at both dates.
6. Urban expansion: built-up extent at two dates (from imagery by an index rule, or a built-up product where one covers the years), the gained area by zone, and the map of where it was gained.
7. Suitability: each criterion rescaled to 0–1 with its direction stated, weights stated (from pairwise comparisons by AHP when the user gives them, with the consistency ratio), and what must never be built on as an exclusion, not as a weight.

## Defaults
- Slope from the finest elevation available; flood constraint from the 100-year depth; built-up from the built surface layer, not from night lights.
- Report areas in km² or ha and shares in percent; say which year each layer describes.

## Cautions
- Global land cover at 10–100 m cannot stand in for a cadastre or a statutory plan: parcels, ownership, plan zones and red lines are not on the platform unless the user uploads them. Say this instead of approximating them.
- Zones without data must stay empty, not zero; a score over fewer factors is not comparable with the others.
- Different land-cover products use different classes: never difference two products.
- Built-up land read from imagery by an index rule overstates where bare soil, fallow fields or quarries are common; across a change of sensor (Landsat 5/7 to 8/9) a small step can be the sensor.

## Ask only when
- The user wants "suitable for what" and has not said (housing, industry, farmland, a facility): the factors and their directions depend on it.
