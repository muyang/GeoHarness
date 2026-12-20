---
id: hydro-meteo-ocean
name: Meteorology, Hydrology, Water Resources and Ocean Management
name_zh: 气象水文、水利与海洋管理
keywords: meteorology, weather, climate, rainfall, precipitation, temperature, heat, humidity, wind speed, solar radiation, climatology, anomaly, hydrology, watershed, catchment, river basin, basin, runoff, discharge, streamflow, river network, reservoir, lake, water resources, water supply, irrigation water, groundwater, drainage, flow accumulation, ocean, marine, sea surface temperature, sst, coastal, coastline, bathymetry, sea level, enso, el nino, la nina, water extent, lake area, reservoir area, water surface area
keywords_zh: 气象, 天气, 气候, 降水, 降雨, 气温, 温度, 高温, 湿度, 风速, 太阳辐射, 距平, 水文, 流域, 集水区, 径流, 流量, 河网, 水库, 湖泊, 水资源, 供水, 水利, 灌溉用水, 地下水, 汇流, 海洋, 海域, 海表温度, 海岸, 海岸线, 水深, 海平面, 厄尔尼诺, 拉尼娜, 水体面积, 湖泊面积, 水库面积, 水面面积
goals: indicator.precipitation, indicator.temperature, indicator.humidity, indicator.wind, indicator.solar, indicator.sst, indicator.depth, kg:climate.precipitation.normal, kg:climate.temperature.normal, kg:climate.precipitation.seasonality, kg:climate.temperature.seasonality, kg:water.river_network, kg:water.basin, kg:water.river, kg:water.lake, kg:water.occurrence, kg:water.surface, kg:geography.coastline, kg:geography.marine_area, kg:environment.freshwater_withdrawal, kg:environment.renewable_water_per_capita, kg:climate.temperature_change, enso.crop_risk, composite.change, composite.trend, indicator.water_extent
operators: gc:operator/zonal-mean, gc:operator/zonal-stats, gc:operator/zone-change, gc:operator/zone-trend, gc:operator/raster-map, gc:operator/choropleth, gc:operator/water-extent, gc:operator/water-extent-share, gc:operator/extent-change
---
## How an expert reads the request
- Decide first between weather (a period: "rainfall in July 2023"), climate (a long-term normal: "average rainfall") and anomaly (a period against its normal: "drier than usual"). They use different data.
- Rainfall over an area is a total over the period (mm), averaged over space; temperature is a mean (°C); never sum temperature or average rainfall over time without saying so.
- Hydrological questions belong to basins, not to administrative units: "water resources of X" should be read on the basins that drain to or through X when a basin layer covers it.
- Ocean questions need a sea area, not a country polygon: the marine area named, or a box at sea.
- "Drought" is a rainfall deficit over months against the normal for those months, not low rainfall as such.

## Method
1. Period and aggregation: total for precipitation, mean for the others; state the months.
2. Zonal mean over basins or administrative zones; for anomalies subtract (or divide by) the normal of the same months.
3. Trends need one value per year for at least ten years, same season each year.
4. Terrain-based hydrology (flow direction, accumulation, watershed) starts from a filled DEM in a projected CRS.
5. Lake or reservoir area from an image: MNDWI above a threshold found on the scene, as a yes/no raster with its area; its change as lost, kept and gained between the same months of two years.

## Defaults
- Climate normal: 1970–2000 (WorldClim). Recent rainfall: CHIRPS, land only, 50°S–50°N.
- Units: mm, °C, m/s, W/m² or kJ/m²/day as the source gives them; say which.

## Cautions
- Gridded rainfall is an estimate blended from satellites and gauges: weak in mountains and where gauges are sparse; not for a single storm at a single town.
- A coarse grid (5–50 km) cannot describe a small catchment or a city district: say so when zones are smaller than a few cells.
- Sea-surface temperature and depth layers stop at the coast; land zones get no value.
- River discharge in the river-network layer is a long-term modelled mean, not a measurement for a date.

## Ask only when
- The season matters and was not given (a monsoon region, "last rainy season").
