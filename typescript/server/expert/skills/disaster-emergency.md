---
id: disaster-emergency
name: Disaster Emergency Management and Public Safety
name_zh: 灾害应急管理与公共安全
keywords: disaster, emergency, hazard, risk assessment, flood, flooding, inundation, exposed, exposure, earthquake, seismic, landslide, typhoon, cyclone, hurricane, storm surge, wildfire, fire hotspot, volcano, drought, evacuation, shelter, rescue, affected population, damage assessment, vulnerability, public safety, early warning, return period, burn severity, burned area, burn scar, forest fire, flood extent, flood mapping, epicentre, epicenter, storm track
keywords_zh: 灾害, 应急, 防灾减灾, 风险评估, 洪水, 洪涝, 内涝, 淹没, 暴露, 地震, 滑坡, 泥石流, 台风, 风暴潮, 火灾, 火点, 火山, 干旱, 疏散, 避难, 救援, 受灾人口, 灾损评估, 脆弱性, 公共安全, 预警, 重现期, 受影响, 过火面积, 过火烈度, 火烧迹地, 森林火灾, 山火, 洪水范围, 淹没范围, 震中, 台风路径
goals: flood.exposure, indicator.flood_exposed_share, kg:flood.extent, kg:flood.hazard_depth.rp10, kg:flood.hazard_depth.rp50, kg:flood.hazard_depth.rp100, kg:flood.hazard_depth.rp500, indicator.earthquakes, kg:hazard.cyclone_track, kg:hazard.fire_hotspot, kg:hazard.volcano, kg:hazard.climate_disaster_affected, indicator.population, indicator.population_density, indicator.hospitals, indicator.healthcare_access, indicator.travel_time_healthcare, indicator.slope, composite.score, composite.ratio, indicator.burn_severity, indicator.quake_exposure, indicator.cyclone_exposure, indicator.water_extent, indicator.distance_hospital
operators: gc:operator/exposure-overlay, gc:operator/flood-exposed-share, gc:operator/zonal-stats, gc:operator/point-count, gc:operator/buffer, gc:operator/zone-score, gc:operator/zone-select, gc:operator/choropleth, gc:operator/burn-severity, gc:operator/burned-share, gc:operator/quake-exposed-share, gc:operator/cyclone-exposed-share, gc:operator/water-extent, gc:operator/water-extent-share, gc:operator/extent-change, gc:operator/distance-to-hospital
---
## How an expert reads the request
- Risk = hazard × exposure × vulnerability. A question about "risk" or "who is affected" needs at least a hazard layer and what is exposed to it (people by default; also hospitals, schools, roads when named).
- "Affected / exposed population" is an overlay of population with the hazard footprint, summed per zone, and usually also as a share of the zone's population.
- Two different situations: an event (a flood mask or track for given dates: what happened) and a scenario (a return-period map: what could happen). Pick by whether the user gives a date or an event name.
- "Which areas need help first" is a ranking: exposed people high, access to healthcare low, and say that this is the reading.
- During a response, speed and a clear caveat beat refinement: use what covers the area now.

## Method
1. Hazard footprint: the event mask, or depth above a threshold for a return period (100-year unless stated; any depth above 0 counts as exposed unless a depth is given).
2. Align the population raster to the hazard grid; overlay; sum per zone; divide by the zone's total for the share.
3. For point hazards (earthquakes, fires, volcanoes): count or buffer by a stated distance, then overlay.
4. Report both the number and the share, with the zones ranked by the number.
5. Burned area: the burn ratio (NBR) of an image before and one after the fire, of the same season; dNBR in the USGS classes; open water left out. Give the area burned, its share by zone, and the severity map.
6. People near an earthquake or a storm track: buffer the epicentres (magnitude 6 and above, 50 km) or the tracks (100 km) and count the people inside. Events just outside the area (an epicentre off the coast) are read too, because the people near them are inside it.
7. Flooded area from an image: water extent after the event compared with the extent before it (gained water), from the same sensor.

## Defaults
- Zones: one administrative level below the area named. Population: the most recent gridded year.
- Flood scenario: 100-year return period. Buffer distances must be stated in the assumptions.

## Cautions
- Global flood maps are river (fluvial) floods at about 90 m without local defences: they overstate exposure behind levees and miss urban drainage (pluvial) and coastal flooding.
- Gridded population is modelled, not a census: small zones carry large relative errors.
- Earthquake counts depend on the magnitude threshold and catalogue period: state both.
- Exposure is not damage or casualties; never present it as such.
- dNBR also rises where vegetation dried out or was harvested between the two images: use images shortly before and after the fire.
- Living within a distance of an epicentre or a track says who was near, not who was harmed: depth, magnitude, the size of the storm and the buildings decide that.

## Ask only when
- The user names an event the platform has no footprint for: say so and offer the scenario map instead.
