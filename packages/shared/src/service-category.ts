import { z } from 'zod';
import { UuidV7Schema } from './id.js';

/**
 * Service categories (Epic 3, TD-311). Each service belongs to exactly one
 * category. Categories are firm-managed, ordered by `sortOrder`, and archived
 * rather than deleted. A category with active services cannot be archived.
 */

export const SERVICE_CATEGORY_LIMITS = {
  nameMax: 120,
  descriptionMax: 1000,
  sortOrderMax: 9999,
} as const;

const categoryFields = {
  name: z
    .string()
    .trim()
    .min(1, 'Enter a category name.')
    .max(SERVICE_CATEGORY_LIMITS.nameMax, 'Use a shorter name.'),
  description: z
    .string()
    .trim()
    .max(SERVICE_CATEGORY_LIMITS.descriptionMax, 'Use a shorter description.'),
  /** Display order; lower numbers come first, ties are ordered by name. */
  sortOrder: z
    .number()
    .int('Use a whole number.')
    .min(0, 'Use zero or more.')
    .max(
      SERVICE_CATEGORY_LIMITS.sortOrderMax,
      `Use at most ${String(SERVICE_CATEGORY_LIMITS.sortOrderMax)}.`,
    ),
};

export const ServiceCategoryCreateRequestSchema = z
  .object({ ...categoryFields, description: categoryFields.description.default('') })
  .strict();

export type ServiceCategoryCreateRequest = z.infer<typeof ServiceCategoryCreateRequestSchema>;
export type ServiceCategoryCreateRequestInput = z.input<typeof ServiceCategoryCreateRequestSchema>;

/** Full replacement of the editable fields, guarded by `If-Match`. */
export const ServiceCategoryUpdateRequestSchema = z.object(categoryFields).strict();

export type ServiceCategoryUpdateRequest = z.infer<typeof ServiceCategoryUpdateRequestSchema>;

export const SERVICE_CATEGORY_STATES = ['active', 'archived'] as const;
export const ServiceCategoryStateSchema = z.enum(SERVICE_CATEGORY_STATES);
export type ServiceCategoryState = z.infer<typeof ServiceCategoryStateSchema>;

export const ServiceCategorySchema = z
  .object({
    id: UuidV7Schema,
    name: z.string().min(1).max(SERVICE_CATEGORY_LIMITS.nameMax),
    description: z.string().max(SERVICE_CATEGORY_LIMITS.descriptionMax),
    sortOrder: z.number().int().min(0).max(SERVICE_CATEGORY_LIMITS.sortOrderMax),
    /** Active services in this category; archiving is refused while it is above zero. */
    activeServiceCount: z.number().int().min(0),
    state: ServiceCategoryStateSchema,
    archivedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    version: z.number().int().positive(),
  })
  .strict();

export type ServiceCategory = z.infer<typeof ServiceCategorySchema>;

export const SERVICE_CATEGORY_LIST_STATE_FILTERS = ['active', 'archived', 'all'] as const;

export const ServiceCategoryListQuerySchema = z
  .object({
    state: z.enum(SERVICE_CATEGORY_LIST_STATE_FILTERS).default('active'),
  })
  .strict();

export type ServiceCategoryListQuery = z.infer<typeof ServiceCategoryListQuerySchema>;

/** Categories are few and deployment-wide, so they are returned whole, in display order. */
export const ServiceCategoryListSchema = z
  .object({
    serviceCategories: z.array(ServiceCategorySchema),
  })
  .strict();

export type ServiceCategoryList = z.infer<typeof ServiceCategoryListSchema>;
