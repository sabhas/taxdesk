import type { ServiceType } from '@taxdesk/shared';

export interface ServiceGroup {
  readonly category: ServiceType['category'];
  readonly services: readonly ServiceType[];
}

/**
 * Groups services under their category (TD-311), categories in display order
 * (sort order, then name) and services in the order given.
 */
export function groupServicesByCategory(services: readonly ServiceType[]): ServiceGroup[] {
  const groups = new Map<string, { category: ServiceType['category']; services: ServiceType[] }>();
  for (const service of services) {
    const group = groups.get(service.category.id);
    if (group === undefined) {
      groups.set(service.category.id, { category: service.category, services: [service] });
    } else {
      group.services.push(service);
    }
  }
  return [...groups.values()].sort((left, right) =>
    left.category.sortOrder === right.category.sortOrder
      ? left.category.name.localeCompare(right.category.name)
      : left.category.sortOrder - right.category.sortOrder,
  );
}
