---
id: surveying-mapping
name: Surveying, Mapping, Geoinformation and Location-Based Services
name_zh: 测绘地理信息与位置服务
keywords: surveying, cartography, base map, basemap, topographic map, coordinate system, projection, reproject, datum, crs, georeference, geocode, geocoding, map scale, digitize, dem, contour, points of interest, poi, location-based, lbs, nearest, positioning, gnss, remote sensing image, imagery, mosaic, orthophoto, band composite, sentinel-2, landsat, true colour, true color, image classification, supervised classification, unsupervised classification, change detection, feature extraction, image interpretation, object recognition, water extraction, building extraction
keywords_zh: 测绘, 制图, 底图, 地形图, 坐标系, 投影, 重投影, 基准, 配准, 地理编码, 比例尺, 数字化, 等高线, 兴趣点, 位置服务, 最近的, 定位, 遥感影像, 影像, 镶嵌, 正射, 波段合成, 真彩色, 哨兵, 数据格式转换, 矢量化, 影像分类, 监督分类, 非监督分类, 变化检测, 变化监测, 地物提取, 影像解译, 目标识别, 水体提取, 建筑提取
goals: indicator.elevation, indicator.slope, kg:terrain.elevation_coarse, kg:reflectance.surface, kg:settlement.place, kg:settlement.city, kg:transport.road, kg:transport.railway, kg:water.river, kg:water.lake, kg:geography.coastline, kg:terrain.peak, kg:feature.generic, indicator.hospitals, indicator.schools, indicator.airports, indicator.image_clusters, indicator.landcover_classified, indicator.water_extent, indicator.builtup_extent, indicator.burn_severity, composite.change
operators: gc:operator/reproject, gc:operator/raster-align, gc:operator/feature-map, gc:operator/raster-map, gc:operator/buffer, gc:operator/point-count, gc:operator/image-clusters, gc:operator/landcover-classification, gc:operator/water-extent, gc:operator/builtup-extent, gc:operator/change-map, gc:operator/extent-change, gc:operator/burn-severity
---
## How an expert reads the request
- Most requests here are "show" or "produce" tasks, not statistics: the features or the image themselves, for an area, correctly referenced. Do not turn "roads in X" or "an image of X" into a table by district.
- "Where is / what is at / nearest" questions are lookups: answer from the gazetteer and the feature layers; only compute when a distance or a count is asked for.
- A request for an image needs four things: sensor, area, period, and how clouds are handled. The period defaults to the most recent season with usable scenes.
- "Convert", "reproject", "align", "mosaic", "clip" are data preparation steps: the result is a dataset, and its CRS, resolution and extent are the acceptance criteria.

## Method
1. Area first; then the layer; then the form (features as features, rasters as rasters).
2. Distances and areas are computed in a projected CRS suited to the area (UTM zone of its centre) or on the ellipsoid, never in degrees.
3. Rasters that are combined are aligned to one grid first (finest sensible resolution, same extent, same nodata).
4. For imagery: mosaic or median over the period, then band selection; an index only if asked.
5. Extraction from an image (water, built-up land): a spectral index and a threshold found on the scene itself (Otsu), stated with its separability; the result is a yes/no raster and its area.
6. Change between two dates: the same months of both years from the same sensor. A continuous index is differenced and judged against the scene’s own median change; two extracted extents are compared as lost, kept and gained. The figures by zone and the change raster go together.
7. Classification: unsupervised (k-means) gives spectral groups that a person names afterwards; supervised learns from a reference land-cover map of the same place and reports agreement on cells held back. A second season separates crops from woods.

## Defaults
- Data are held in EPSG:4326; say the CRS used for any measurement.
- Elevation: orthometric heights as given by the DEM; name the DEM and its resolution.

## Cautions
- The platform serves open global data (OpenStreetMap, Natural Earth, Copernicus/ASTER DEMs, Sentinel-2, Landsat, MODIS). It has no national base maps, survey control, cadastral or classified data; OSM completeness varies strongly by country.
- Web-map tiles and geocoder results are not survey products: no accuracy claim beyond the source's.
- An elevation in a DEM cell is not a spot height; DEMs from different sources use different vertical datums and may differ by tens of metres.
- Imagery is served for a few square degrees at a time, and coarser than its source for large areas: a city or a district works, a whole country does not. Say so at the start instead of failing late.
- Agreement with a reference map is not accuracy against the ground, and an index rule confuses bare soil with buildings and shadow with water: name the weakest classes.

## Ask only when
- The purpose fixes the product (print scale, CRS required by a client) and it was not said.
