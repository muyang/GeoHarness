---
id: eco-environment
name: Natural Resources and Eco-Environmental Monitoring
name_zh: 自然资源与生态环境监测
keywords: ecology, ecological, ecosystem, environmental monitoring, vegetation cover, vegetation, greenness, ndvi, evi, npp, net primary productivity, deforestation, forest loss, forest cover, land degradation, desertification, wetland, mangrove, biodiversity, protected area, habitat, carbon stock, soil carbon, soil erosion, air quality, pm2.5, emissions, co2, water quality, surface water change, glacier, land cover change, water extent, water body, water area, change detection, vegetation change, burned area, land cover classification
keywords_zh: 生态, 环境监测, 自然资源, 植被, 植被覆盖, 绿度, 净初级生产力, 毁林, 森林损失, 森林覆盖, 土地退化, 荒漠化, 湿地, 红树林, 生物多样性, 保护区, 栖息地, 碳储量, 土壤有机碳, 水土流失, 空气质量, 碳排放, 水体变化, 冰川, 土地覆盖变化, 生态质量, 水体面积, 水域面积, 水体范围, 变化检测, 变化监测, 植被变化, 过火面积, 土地覆盖分类
goals: indicator.ndvi, indicator.evi, kg:vegetation.npp, indicator.forest_loss, indicator.landcover, kg:landcover.class, kg:land.degradation, kg:ecology.mangrove, kg:ecology.reef, kg:cryosphere.glacier, kg:water.occurrence, kg:water.surface, indicator.ndwi, kg:soil.organic_carbon, kg:soil.carbon_stock, kg:hazard.fire_hotspot, kg:environment.pm25, kg:environment.co2_per_capita, kg:environment.forest_area_share, kg:environment.protected_share, kg:environment.forest_carbon_stock, composite.change, composite.trend, indicator.water_extent, indicator.burn_severity, indicator.landcover_classified, indicator.image_clusters
operators: gc:operator/zonal-mean, gc:operator/class-share, gc:operator/zone-change, gc:operator/zone-trend, gc:operator/zonal-stats, gc:operator/raster-map, gc:operator/choropleth, gc:operator/water-extent, gc:operator/water-extent-share, gc:operator/extent-change, gc:operator/change-map, gc:operator/burn-severity, gc:operator/burned-share, gc:operator/landcover-classification, gc:operator/image-clusters
---
## How an expert reads the request
- "Monitoring", "status and change", "how has X changed" need a baseline and a later date from the same source; a single date is a status map, not monitoring.
- "Vegetation condition / 植被状况" means a greenness index (NDVI by default, EVI where canopies are dense) over the growing season, not one scene.
- "Degradation", "greening", "browning" are trends: at least five years of the same index, same months each year.
- "Ecological quality" without a definition is a composite: greenness, land cover, water and pressure (built-up, population). Name the parts and their directions.
- Country-level environment statistics (emissions, protected share, PM2.5) are tables by country; do not compute them from rasters when the table exists.

## Method
1. Seasonal composite (median or maximum over the growing season) before any zonal statistic; compare like months with like months.
2. Mean of the index per zone for condition; share of each class per zone for land cover; difference of two dates for change; slope of the yearly series for trend.
3. Report change in the index's own units and, for areas, in km² or percent of the zone.
4. Mask water, snow and cloud before averaging vegetation indices.
5. Surface water and its change: MNDWI with a threshold found on the scene; the same months of the two years; report lost, kept and gained area, not only the net figure, with the map of where.
6. Vegetation change inside the zones: the two NDVI rasters are also differenced cell by cell, and a cell counts as changed only where it stands out from the scene’s own median change.

## Defaults
- Zones: the administrative level below the area named; a grid for a protected area or a drawn box.
- Period: the last complete growing season; for trends, the longest run one sensor covers.

## Cautions
- Indices from different sensors (MODIS, Landsat, Sentinel-2) are not interchangeable: never mix them inside one change or trend.
- A year-to-year NDVI difference mostly shows rainfall. Say so, and prefer multi-year trends for degradation claims.
- Forest loss is not net deforestation (it ignores regrowth), and tree-cover loss includes plantations and fire.
- Surface water occurrence describes decades; it is not the water extent on a given date.
- Two extents extracted separately each carry their own errors: scattered gained or lost cells along shores are mostly noise; read the net change of a zone first.

## Ask only when
- "Change" has no dates and no obvious default (the user names an event or a policy without a year).
