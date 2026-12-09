import type { City, ServiceArea, Vendor, Category, Service } from '../types/domain.ts';

export const LAUNCH_CITIES: City[] = [
  ['delhi', 'Delhi', 'Delhi'],
  ['shahjahanpur', 'Shahjahanpur', 'Uttar Pradesh'],
  ['sitapur', 'Sitapur', 'Uttar Pradesh'],
  ['bareilly', 'Bareilly', 'Uttar Pradesh'],
].map(([slug, name, state]) => ({
  id: `city_${slug}`, slug, name, state, active: true, isDemo: false,
}));

export const LAUNCH_CITY_NAMES = LAUNCH_CITIES.map(city => city.name).join(' · ');
const launchIds = new Set(LAUNCH_CITIES.map(city => city.id));

export const isLaunchArea = (area: ServiceArea) =>
  launchIds.has(area.cityId) && area.active && !area.isDemo;
export const isRealVendor = (vendor: Vendor) =>
  !vendor.isDemo && !vendor.uid.startsWith('vendor_demo_');
export const isPublicCategory = (category: Category) => category.id !== 'cat_aesthetics';
export const isPublicService = (service: Service) =>
  service.categoryId !== 'cat_aesthetics' && !service.id.startsWith('srv_beedare_');
