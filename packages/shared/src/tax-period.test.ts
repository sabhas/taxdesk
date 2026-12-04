import { describe, expect, it } from 'vitest';
import {
  CaseCreateRequestSchema,
  ServiceTypeCreateRequestSchema,
  TaxPeriodSchema,
  caseLineDescription,
  formatTaxPeriod,
  nextTaxPeriod,
  periodCoveredOn,
  periodDueDate,
  periodFromDate,
  periodOpeningDate,
  periodToDate,
  previousTaxPeriod,
  taxYearForPeriod,
} from './index.js';

describe('tax periods (Epic 10, ADR 0016)', () => {
  it('accepts YYYY-MM months only', () => {
    expect(TaxPeriodSchema.safeParse('2026-11').success).toBe(true);
    for (const bad of ['2026-13', '2026-00', '2026-1', '26-11', '2026-11-01', '1999-12']) {
      expect(TaxPeriodSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('steps across year boundaries', () => {
    expect(nextTaxPeriod('2026-12')).toBe('2027-01');
    expect(previousTaxPeriod('2027-01')).toBe('2026-12');
    expect(nextTaxPeriod('2026-06')).toBe('2026-07');
  });

  it('names the July–June tax year after the year it ends in', () => {
    expect(taxYearForPeriod('2026-06')).toBe(2026);
    expect(taxYearForPeriod('2026-07')).toBe(2027);
    expect(taxYearForPeriod('2026-11')).toBe(2027);
    expect(taxYearForPeriod('2027-01')).toBe(2027);
  });

  it('opens a case on the 1st for the month before, due the next month', () => {
    expect(periodCoveredOn('2026-12-01')).toBe('2026-11');
    expect(periodCoveredOn('2027-01-31')).toBe('2026-12');
    expect(periodCoveredOn('2026-07-01')).toBe('2026-06');
    expect(periodOpeningDate('2026-11')).toBe('2026-12-01');
    expect(periodOpeningDate('2026-12')).toBe('2027-01-01');
    expect(periodDueDate('2026-11', 18)).toBe('2026-12-18');
    expect(periodDueDate('2026-12', 1)).toBe('2027-01-01');
    expect(() => periodDueDate('2026-11', 29)).toThrow();
    expect(() => periodDueDate('2026-11', 0)).toThrow();
  });

  it('converts between the stored first-of-month date and the period', () => {
    expect(periodToDate('2026-11')).toBe('2026-11-01');
    expect(periodFromDate('2026-11-01')).toBe('2026-11');
    expect(formatTaxPeriod('2026-11')).toBe('Nov 2026');
    expect(formatTaxPeriod('2027-01')).toBe('Jan 2027');
  });

  it('shows the month on a monthly case invoice line (TD-1009)', () => {
    expect(caseLineDescription('Sales Tax - STR Original', 2027, '2026-11')).toBe(
      'Sales Tax - STR Original — Nov 2026',
    );
    expect(caseLineDescription('Income tax return', 2026)).toBe(
      'Income tax return (tax year 2026)',
    );
  });
});

describe('Epic 10 request contracts', () => {
  const base = {
    clientId: '019ab3f0-0000-7000-8000-0000000000c1',
    serviceTypeId: '019ab3f0-0000-7000-8000-0000000000a1',
    dueDate: '2026-12-18',
    primaryConsultantUserId: null,
    reviewerUserId: null,
  };

  it('opens a case with a tax year or a tax period', () => {
    expect(CaseCreateRequestSchema.safeParse({ ...base, taxYear: 2026 }).success).toBe(true);
    expect(CaseCreateRequestSchema.safeParse({ ...base, taxPeriod: '2026-11' }).success).toBe(true);
    expect(CaseCreateRequestSchema.safeParse(base).success).toBe(false);
  });

  it('requires a due day for a monthly service and none for an annual one', () => {
    const service = {
      name: 'Monthly return',
      description: '',
      defaultFeeMinor: 0,
      defaultDeadlineOffsetDays: 30,
      duplicateCasePolicy: 'block' as const,
      categoryId: '019ab3f0-0000-7000-8000-000000000001',
      workflowTemplateId: '019ab3f0-0000-7000-8000-000000000002',
    };
    const parse = (extra: Record<string, unknown>) =>
      ServiceTypeCreateRequestSchema.safeParse({ ...service, ...extra }).success;
    expect(parse({})).toBe(true);
    expect(parse({ filingFrequency: 'monthly', monthlyDueDay: 18 })).toBe(true);
    expect(parse({ filingFrequency: 'monthly', monthlyDueDay: null })).toBe(false);
    expect(parse({ filingFrequency: 'monthly', monthlyDueDay: 29 })).toBe(false);
    expect(parse({ filingFrequency: 'annual', monthlyDueDay: 18 })).toBe(false);
    expect(parse({ filingFrequency: 'annual', monthlyDueDay: null })).toBe(true);
  });
});
