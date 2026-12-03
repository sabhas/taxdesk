import { describe, expect, it } from 'vitest';
import {
  ServiceCategoryCreateRequestSchema,
  ServiceCategoryUpdateRequestSchema,
} from './service-category.js';
import { ServiceTypeCreateRequestSchema } from './service-type.js';

const CATEGORY = '019ab3f0-0000-7000-8000-000000000001';
const TEMPLATE = '0198a000-0000-7000-8000-000000000001';

describe('service category contracts (TD-311)', () => {
  it('trims the name, defaults the description, and bounds the display order', () => {
    expect(
      ServiceCategoryCreateRequestSchema.parse({ name: '  Income Tax ', sortOrder: 10 }),
    ).toEqual({ name: 'Income Tax', description: '', sortOrder: 10 });
    for (const sortOrder of [-1, 10_000, 1.5]) {
      expect(
        ServiceCategoryCreateRequestSchema.safeParse({ name: 'X', sortOrder }).success,
        String(sortOrder),
      ).toBe(false);
    }
    expect(ServiceCategoryCreateRequestSchema.safeParse({ name: ' ', sortOrder: 1 }).success).toBe(
      false,
    );
  });

  it('requires every field on update and rejects unknown ones', () => {
    expect(
      ServiceCategoryUpdateRequestSchema.safeParse({ name: 'Sales Tax', sortOrder: 20 }).success,
    ).toBe(false);
    expect(
      ServiceCategoryUpdateRequestSchema.safeParse({
        name: 'Sales Tax',
        description: '',
        sortOrder: 20,
        state: 'archived',
      }).success,
    ).toBe(false);
  });
});

describe('service contracts (TD-311)', () => {
  const base = {
    name: 'Individual return',
    defaultFeeMinor: 0,
    defaultDeadlineOffsetDays: 30,
    duplicateCasePolicy: 'warn',
  };

  it('requires a category and a workflow', () => {
    expect(
      ServiceTypeCreateRequestSchema.safeParse({
        ...base,
        categoryId: CATEGORY,
        workflowTemplateId: TEMPLATE,
      }).success,
    ).toBe(true);
    const missing = ServiceTypeCreateRequestSchema.safeParse({
      ...base,
      categoryId: '',
      workflowTemplateId: '',
    });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues.map((issue) => issue.message)).toEqual([
      'Choose a category.',
      'Choose a workflow.',
    ]);
    expect(
      ServiceTypeCreateRequestSchema.safeParse({
        ...base,
        categoryId: CATEGORY,
        workflowTemplateId: null,
      }).success,
    ).toBe(false);
  });
});
