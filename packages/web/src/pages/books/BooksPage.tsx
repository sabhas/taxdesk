import { NavLink } from 'react-router';
import { PermissionDenied } from '../../components/feedback.js';
import { PageHeader } from '../../components/layout/PageHeader.js';
import { ROUTE_PATHS } from '../../routes.js';
import { useSession } from '../../session/session-context.js';
import { BookReportsSection } from './BookReportsSection.js';
import { CategoriesSection } from './CategoriesSection.js';
import { EntriesSection } from './EntriesSection.js';

export type BooksSection = 'expenses' | 'income' | 'categories' | 'reports';

const TABS: readonly { key: BooksSection; label: string; path: string }[] = [
  { key: 'expenses', label: 'Expenses', path: ROUTE_PATHS.books },
  { key: 'income', label: 'Other income', path: ROUTE_PATHS.booksIncome },
  { key: 'categories', label: 'Categories', path: ROUTE_PATHS.booksCategories },
  { key: 'reports', label: 'Reports', path: ROUTE_PATHS.booksReports },
];

/**
 * The firm's own books (Epic 9). Visible only with `bookkeeping.read`; create
 * and edit controls need `bookkeeping.manage`; reversing needs
 * `bookkeeping.reverse`. The API enforces all three.
 */
export function BooksPage({ section }: { section: BooksSection }) {
  const { can } = useSession();
  if (!can('bookkeeping.read')) {
    return <PermissionDenied />;
  }
  const canManage = can('bookkeeping.manage');
  return (
    <>
      <PageHeader
        id="books-heading"
        title="Books"
        description="The firm’s own expenses and other income, on a cash basis. Client invoice payments are counted automatically."
      />
      <nav aria-label="Books sections" className="mb-5 flex flex-wrap gap-1 border-b">
        {TABS.map((tab) => (
          <NavLink
            key={tab.key}
            to={tab.path}
            end
            className={({ isActive }) =>
              `-mb-px border-b-2 px-3 py-2 text-sm font-medium ${
                isActive
                  ? 'border-primary text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`
            }
          >
            {tab.label}
          </NavLink>
        ))}
      </nav>
      {section === 'expenses' && (
        <EntriesSection
          kind="expense"
          canManage={canManage}
          canReverse={can('bookkeeping.reverse')}
        />
      )}
      {section === 'income' && (
        <EntriesSection
          kind="income"
          canManage={canManage}
          canReverse={can('bookkeeping.reverse')}
        />
      )}
      {section === 'categories' && <CategoriesSection canManage={canManage} />}
      {section === 'reports' && (
        <BookReportsSection canChangePeriod={can('firm.settings.manage')} />
      )}
    </>
  );
}
