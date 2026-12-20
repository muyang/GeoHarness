---
id: agri-forestry
name: Precision Agriculture and Forestry Management
name_zh: 精准农业与林业管理
keywords: agriculture, agricultural, farming, farmland, cropland, crop, crops, crop yield, yield, harvest, growing season, phenology, crop condition, crop monitoring, irrigation, fertilizer, soil fertility, soil ph, soil moisture, drought stress, precision agriculture, arable, maize, rice, wheat, soybean, cereal, food security, pasture, grazing, forestry, forest management, timber, plantation, forest inventory, canopy, afforestation, reforestation, forest fire, burn severity, burned forest, crop mapping, crop classification
keywords_zh: 农业, 农田, 耕地, 作物, 产量, 单产, 收成, 生长季, 物候, 长势, 作物监测, 灌溉, 施肥, 土壤肥力, 土壤酸碱度, 墒情, 旱情, 精准农业, 玉米, 水稻, 小麦, 大豆, 谷物, 粮食安全, 牧场, 草地, 林业, 森林经营, 木材, 人工林, 森林资源清查, 郁闭度, 造林, 森林火灾, 过火烈度, 过火林地, 作物制图, 作物分类
goals: indicator.ndvi, indicator.evi, kg:vegetation.npp, indicator.landcover, kg:landcover.class, indicator.precipitation, indicator.temperature, kg:soil.ph, kg:soil.organic_carbon, kg:soil.nitrogen, kg:soil.clay, kg:soil.sand, kg:soil.cec, indicator.slope, indicator.cereal_yield, indicator.maize_production, indicator.rice_production, indicator.wheat_production, indicator.soybean_production, kg:agriculture.cropland_area, kg:agriculture.irrigated_share, kg:agriculture.fertilizer_use, kg:agriculture.arable_share, indicator.forest_loss, kg:environment.forest_area_share, kg:hazard.fire_hotspot, enso.crop_risk, composite.score, composite.change, composite.trend, indicator.burn_severity, indicator.landcover_classified
operators: gc:operator/zonal-mean, gc:operator/class-share, gc:operator/zone-change, gc:operator/zone-trend, gc:operator/zone-score, gc:operator/zone-select, gc:operator/choropleth, gc:operator/burn-severity, gc:operator/burned-share, gc:operator/change-map, gc:operator/landcover-classification
---
## How an expert reads the request
- "Crop condition / 长势" is a vegetation index over cropland in the current growing season, compared with the same weeks of earlier years, not the index over everything in the district.
- "Yield" and "production" by country come from statistics tables; below country level the platform has no yield data, only proxies (index, rainfall, soil). Say which one is being used.
- "Suitable for crop X" is a multi-criteria evaluation: rainfall and temperature in the growing season, soil pH and texture, slope, each with the crop's preferred range.
- "Drought on farmland" is rainfall deficit plus index decline, both against the same months of other years.
- Forestry questions separate stock (cover, canopy, carbon) from change (loss, fire, regrowth); ask of the data which of the two it measures.

## Method
1. Restrict to the land that matters: the cropland (or forest) class share per zone tells how much of the zone the statistic speaks for.
2. Seasonal composite of the index over the crop's months; zonal mean; difference from the multi-year mean of the same months.
3. Soil and terrain are static layers: one zonal mean each. Use the topsoil layer (0–5 cm or 0–30 cm) and name its depth.
4. For suitability: score with directions (or a preferred range turned into distance from the optimum), then rank zones.
5. Forest fire: burn severity from dNBR (an image before and one after, same season), the burned area by zone, and the severity classes as a map.
6. Telling crops from woods and grass in an image needs a second season: classify from a summer and a winter image together.

## Defaults
- Growing season: taken from the region's calendar when known (Northern temperate: April–September); otherwise the calendar year, stated as an assumption.
- Zones: districts, or a grid inside one farm area or drawn box.

## Cautions
- At 250 m–1 km a pixel mixes fields, trees and villages; field-level statements need 10–30 m imagery and a cropland mask.
- Global soil maps at 250 m–1 km are predictions: fit for regional comparison, not for a fertiliser recipe on one field.
- Country crop statistics lag by one to two years and differ in definition between countries.
- The platform has no parcel boundaries, crop-type maps or farm management records unless the user uploads them.

## Ask only when
- The crop or the season decides the answer and neither was given.
