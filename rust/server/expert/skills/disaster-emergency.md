---
id: disaster-emergency
name: Disaster Emergency Management and Public Safety
name_zh: 灾害应急管理与公共安全
keywords: disaster, emergency, hazard, risk assessment, flood, flooding, inundation, exposed, exposure, earthquake, seismic, landslide, typhoon, cyclone, hurricane, storm surge, wildfire, fire hotspot, volcano, drought, evacuation, shelter, rescue, affected population, damage assessment, vulnerability, public safety, early warning, return period
keywords_zh: 灾害, 应急, 防灾减灾, 风险评估, 洪水, 洪涝, 内涝, 淹没, 暴露, 地震, 滑坡, 泥石流, 台风, 风暴潮, 火灾, 火点, 火山, 干旱, 疏散, 避难, 救援, 受灾人口, 灾损评估, 脆弱性, 公共安全, 预警, 重现期, 受影响
goals: flood.exposure, indicator.flood_exposed_share, kg:flood.extent, kg:flood.hazard_depth.rp10, kg:flood.hazard_depth.rp50, kg:flood.hazard_depth.rp100, kg:flood.hazard_depth.rp500, indicator.earthquakes, kg:hazard.cyclone_track, kg:hazard.fire_hotspot, kg:hazard.volcano, kg:hazard.climate_disaster_affected, indicator.population, indicator.population_density, indicator.hospitals, indicator.healthcare_access, indicator.travel_time_healthcare, indicator.slope, composite.score, composite.ratio
operators: gc:operator/exposure-overlay, gc:operator/flood-exposed-share, gc:operator/zonal-stats, gc:operator/point-count, gc:operator/buffer, gc:operator/zone-score, gc:operator/zone-select, gc:operator/choropleth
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

## Defaults
- Zones: one administrative level below the area named. Population: the most recent gridded year.
- Flood scenario: 100-year return period. Buffer distances must be stated in the assumptions.

## Cautions
- Global flood maps are river (fluvial) floods at about 90 m without local defences: they overstate exposure behind levees and miss urban drainage (pluvial) and coastal flooding.
- Gridded population is modelled, not a census: small zones carry large relative errors.
- Earthquake counts depend on the magnitude threshold and catalogue period: state both.
- Exposure is not damage or casualties; never present it as such.

## Ask only when
- The user names an event the platform has no footprint for: say so and offer the scenario map instead.
