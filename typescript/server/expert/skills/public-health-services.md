---
id: public-health-services
name: Public Health and Public Services
name_zh: 公共卫生与公共服务
keywords: public health, health, healthcare, health care, hospital, hospitals, clinic, medical, doctors, physicians, hospital beds, disease, epidemic, epidemiology, mortality, life expectancy, vaccination, immunization, malaria, tuberculosis, access to healthcare, health access, underserved, service coverage, public service, public services, school, schools, education, equity, equality of access, elderly, ageing, aging, sanitation, drinking water, facility coverage, 2sfca, distance to hospital, distance to school, remoteness
keywords_zh: 公共卫生, 卫生, 医疗, 医院, 诊所, 医生, 床位, 疾病, 疫情, 流行病, 死亡率, 预期寿命, 疫苗, 免疫, 疟疾, 结核, 就医可达性, 医疗可达性, 服务不足, 服务覆盖, 公共服务, 学校, 教育, 公平性, 均等化, 老年人, 老龄化, 卫生设施, 饮用水, 设施覆盖, 两步移动搜索, 到医院的距离, 到学校的距离, 偏远程度
goals: indicator.hospitals, indicator.schools, indicator.healthcare_access, indicator.travel_time_healthcare, indicator.spatial_access, kg:accessibility.travel_time_healthcare_walk, indicator.population, indicator.population_density, indicator.relative_wealth, kg:health.life_expectancy, kg:health.infant_mortality, kg:health.under5_mortality, kg:health.maternal_mortality, kg:health.physicians, kg:health.hospital_beds, kg:health.expenditure_per_capita, kg:health.uhc_index, kg:health.malaria_incidence, kg:health.tb_incidence, kg:health.measles_immunization, kg:population.aged_65_share, kg:infrastructure.basic_sanitation, kg:infrastructure.basic_water, kg:education.literacy_rate, kg:environment.pm25, composite.ratio, composite.score, indicator.distance_hospital, indicator.distance_school
operators: gc:operator/two-step-fca, gc:operator/healthcare-1h-share, gc:operator/point-count, gc:operator/zone-ratio, gc:operator/coverage-ratio, gc:operator/buffer, gc:operator/zone-score, gc:operator/zone-select, gc:operator/choropleth, gc:operator/distance-to-hospital, gc:operator/distance-to-school
---
## How an expert reads the request
- "Enough hospitals / 医疗资源是否充足" is a rate, not a count: facilities (or beds, doctors) per 10,000 or 100,000 residents per zone.
- "Access to healthcare" is about time: the share of residents within a travel time (1 hour by default, the standard for emergency care), or the mean travel time. Supply and demand together (who competes for the same hospital) is spatial accessibility (2SFCA).
- "Underserved areas / 服务薄弱地区" is a ranking: low rate or long travel time, weighted by how many people live there, and wealth low when equity is the point.
- Health outcomes (life expectancy, mortality, disease incidence, immunisation) are statistics by country; the platform has no sub-national or patient data.
- The same reading holds for schools and other public services: count → rate per population → reach → equity.

## Method
1. Facilities in the area (points); population per zone; rate = facilities / population × 100,000.
2. Reach: population within the travel-time threshold divided by all population of the zone.
3. 2SFCA: catchment by travel time around each facility, supply-to-demand ratio per facility, summed over the facilities each resident can reach.
4. Equity: rank zones by need (population, wealth) against provision; show both, not only the score.
5. Remoteness from a service: the mean straight-line distance from the places of a zone to the nearest facility; for time on the road use the travel-time layers instead.

## Defaults
- Rates per 100,000 people; travel-time threshold 60 minutes motorised, 30 minutes walking when walking is asked.
- Zones: districts for a city or province, countries for international comparisons.

## Cautions
- Facility points come from OpenStreetMap and open registers: private clinics and small posts are uneven, and a point carries no beds, staff or specialty. A count of "hospitals" mixes a teaching hospital with a 10-bed unit.
- Small zones with few residents give unstable rates; say when a rate rests on fewer than a handful of facilities.
- Results by area must not be read as statements about individuals (ecological fallacy); the platform holds no personal health data and must not be asked to locate patients.
- Country health statistics differ in year and definition: give the year used.

## Ask only when
- The service is unclear ("public services" without naming which) and no default list fits.
