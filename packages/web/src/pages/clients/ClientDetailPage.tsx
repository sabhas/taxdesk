import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { Archive, ArchiveRestore, Pencil } from 'lucide-react';
import type { Client, ClientActivity } from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DocumentTitle } from '@/lib/document-title';
import type { ApiError } from '../../api-client.js';
import { getClient, listClientActivity } from '../../client-api.js';
import {
  EmptyState,
  ErrorAlert,
  InfoNotice,
  LoadingMessage,
  SuccessNotice,
  type ErrorNotice,
} from '../../components/feedback.js';
import { PageHeader } from '../../components/layout/PageHeader.js';
import { InvoicesCard } from '../billing/InvoicesCard.js';
import { ClientCasesCard } from '../cases/ClientCasesCard.js';
import { DocumentsPanel } from '../documents/DocumentsPanel.js';
import { CASE_READ_PERMISSIONS, ROUTE_PATHS, clientPath, editClientPath } from '../../routes.js';
import { useSession } from '../../session/session-context.js';
import { toErrorNotice } from '../error-notice.js';
import { AopLinksCard } from './AopLinksCard.js';
import { ClientStateDialog } from './ClientStateDialog.js';
import {
  ACTIVITY_LABELS,
  CLIENT_FIELD_LABELS,
  CLIENT_TYPE_LABELS,
  formatDate,
  formatDateTime,
} from './client-format.js';

const ACTIVITY_PAGE = 20;

function Detail({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[10rem_minmax(0,1fr)]">
      <dt className="text-sm text-muted-foreground">{term}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

function ActivityEntry({ event }: { event: ClientActivity }) {
  return (
    <li className="border-b py-3 last:border-b-0">
      <p className="text-sm">
        <span className="font-medium">{event.actor?.displayName ?? 'System'}</span>{' '}
        {ACTIVITY_LABELS[event.action].toLowerCase()}
      </p>
      <p className="text-xs text-muted-foreground">
        <time dateTime={event.occurredAt}>{formatDateTime(event.occurredAt)}</time>
      </p>
      {event.changedFields.length > 0 && (
        <p className="mt-1 text-sm text-muted-foreground">
          Changed: {event.changedFields.map((field) => CLIENT_FIELD_LABELS[field]).join(', ')}
        </p>
      )}
      {(event.cnicMasked !== null || event.ntnMasked !== null) && (
        <p className="mt-1 font-mono text-xs text-muted-foreground">
          {[
            event.cnicMasked === null ? null : `CNIC ${event.cnicMasked}`,
            event.ntnMasked === null ? null : `NTN ${event.ntnMasked}`,
          ]
            .filter((part) => part !== null)
            .join(' · ')}
        </p>
      )}
      {event.closedOn !== null && (
        <p className="mt-1 text-sm">
          <span className="text-muted-foreground">Closing date:</span> {formatDate(event.closedOn)}
        </p>
      )}
      {event.remarks !== null && (
        <p className="mt-1 text-sm">
          <span className="text-muted-foreground">Remarks:</span> {event.remarks}
        </p>
      )}
      {event.overrideReason !== null && (
        <p className="mt-1 text-sm">
          <span className="text-muted-foreground">Reason:</span> {event.overrideReason}
        </p>
      )}
    </li>
  );
}

/**
 * One client record: summary, contacts, assignment, and its safe activity
 * history. National identifiers are only ever shown masked; the API never
 * returns them in full.
 */
export function ClientDetailPage() {
  const { clientId = '' } = useParams();
  const location = useLocation();
  const { can } = useSession();
  const [client, setClient] = useState<Client | null>(null);
  const [activity, setActivity] = useState<readonly ClientActivity[] | null>(null);
  const [activityCursor, setActivityCursor] = useState<string | null>(null);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [success, setSuccess] = useState<string | null>(
    typeof (location.state as { notice?: unknown } | null)?.notice === 'string'
      ? (location.state as { notice: string }).notice
      : null,
  );
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [loadingActivity, setLoadingActivity] = useState(false);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [record, history] = await Promise.all([
          getClient(clientId, signal),
          listClientActivity(clientId, { limit: ACTIVITY_PAGE }, signal),
        ]);
        setClient(record);
        setActivity(history.events);
        setActivityCursor(history.nextCursor);
      } catch (error) {
        if (signal?.aborted !== true) {
          setNotice(toErrorNotice(error, 'Could not load this client'));
        }
      }
    },
    [clientId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load]);

  async function stateChanged(updated: Client): Promise<void> {
    setClient(updated);
    setConfirmOpen(false);
    setNotice(null);
    setSuccess(updated.state === 'archived' ? 'Client closed.' : 'Client reopened.');
    try {
      const history = await listClientActivity(updated.id, { limit: ACTIVITY_PAGE });
      setActivity(history.events);
      setActivityCursor(history.nextCursor);
    } catch {
      // The state change is saved; the history refreshes on the next load.
    }
  }

  async function stateConflict(error: ApiError): Promise<void> {
    setConfirmOpen(false);
    setNotice({
      title: 'This client changed',
      message:
        'Someone else updated this client while you were viewing it. The latest version is shown below; review it and try again.',
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    });
    await load();
  }

  async function loadMoreActivity(): Promise<void> {
    if (activityCursor === null) {
      return;
    }
    setLoadingActivity(true);
    try {
      const history = await listClientActivity(clientId, {
        limit: ACTIVITY_PAGE,
        cursor: activityCursor,
      });
      setActivity((current) => [...(current ?? []), ...history.events]);
      setActivityCursor(history.nextCursor);
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not load more activity'));
    } finally {
      setLoadingActivity(false);
    }
  }

  if (client === null) {
    return (
      <section aria-labelledby="client-heading">
        <DocumentTitle title="Client" />
        <PageHeader id="client-heading" title="Client" />
        {notice !== null ? (
          <>
            <ErrorAlert notice={notice} />
            <Link to={ROUTE_PATHS.clients} className={buttonVariants({ variant: 'outline' })}>
              Back to clients
            </Link>
          </>
        ) : (
          <LoadingMessage>Loading client…</LoadingMessage>
        )}
      </section>
    );
  }

  const canManage = can('clients.manage');
  const archived = client.state === 'archived';

  return (
    <section aria-labelledby="client-heading">
      <DocumentTitle title={client.displayName} />
      <PageHeader
        id="client-heading"
        title={client.displayName}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{client.clientCode}</span>
            <span aria-hidden="true">·</span>
            <span>{CLIENT_TYPE_LABELS[client.type]}</span>
            <Badge variant={archived ? 'secondary' : 'success'}>
              {archived ? 'Closed' : 'Active'}
            </Badge>
            {client.registeredForGst && (
              <Badge variant="outline" title="Registered for GST (Sales Tax)">
                GST
              </Badge>
            )}
            {client.registeredForPst && (
              <Badge variant="outline" title="Registered for PST (Sales Tax on Services)">
                PST
              </Badge>
            )}
          </span>
        }
        actions={
          canManage ? (
            <>
              {!archived && (
                <Link
                  to={editClientPath(client.id)}
                  className={buttonVariants({ variant: 'outline' })}
                >
                  <Pencil aria-hidden="true" />
                  Edit
                </Link>
              )}
              <Button
                type="button"
                variant={archived ? 'outline' : 'destructive'}
                onClick={() => {
                  setConfirmOpen(true);
                }}
              >
                {archived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
                {archived ? 'Reopen' : 'Close client'}
              </Button>
            </>
          ) : undefined
        }
      />
      {notice !== null && <ErrorAlert notice={notice} />}
      {success !== null && <SuccessNotice>{success}</SuccessNotice>}
      {archived && client.archivedAt !== null && (
        <InfoNotice tone="warning">
          {client.closedOn === null
            ? `Closed (archived on ${formatDateTime(client.archivedAt)}).`
            : `Closed on ${formatDate(client.closedOn)}.`}{' '}
          {client.closingRemarks !== null && (
            <>
              <span className="font-medium">Closing remarks:</span> {client.closingRemarks}{' '}
            </>
          )}
          Closed clients are hidden from default search and selection lists and cannot be edited
          until reopened.
        </InfoNotice>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>
                <h2 className="text-base font-semibold">Summary</h2>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="space-y-3">
                <Detail term="Legal name">{client.legalName}</Detail>
                <Detail term="Display name">{client.displayName}</Detail>
                {client.type === 'individual' && (
                  <Detail term="CNIC">
                    <span className="font-mono">{client.cnicMasked ?? '—'}</span>
                  </Detail>
                )}
                <Detail term="NTN">
                  <span className="font-mono">{client.ntnMasked ?? 'Not recorded'}</span>
                </Detail>
                <Detail term="Assigned manager">
                  {client.assignedManager?.displayName ?? 'Unassigned'}
                </Detail>
                <Detail term="Onboarded on">{formatDate(client.onboardedOn)}</Detail>
                <Detail term="Onboarding remarks">
                  {client.onboardingRemarks === '' ? (
                    <span className="text-muted-foreground">None</span>
                  ) : (
                    <span className="whitespace-pre-wrap">{client.onboardingRemarks}</span>
                  )}
                </Detail>
                {archived && (
                  <>
                    <Detail term="Closed on">
                      {client.closedOn === null ? (
                        <span className="text-muted-foreground">Not recorded</span>
                      ) : (
                        formatDate(client.closedOn)
                      )}
                    </Detail>
                    <Detail term="Closing remarks">
                      {client.closingRemarks === null ? (
                        <span className="text-muted-foreground">Not recorded</span>
                      ) : (
                        <span className="whitespace-pre-wrap">{client.closingRemarks}</span>
                      )}
                    </Detail>
                  </>
                )}
                <Detail term="Sales tax registration">
                  {client.registeredForGst || client.registeredForPst
                    ? [
                        client.registeredForGst ? 'GST (Sales Tax)' : null,
                        client.registeredForPst ? 'PST (Sales Tax on Services)' : null,
                      ]
                        .filter((part) => part !== null)
                        .join(', ')
                    : 'Not registered'}
                </Detail>
                {client.parentClient !== null && (
                  <Detail term="Part of">
                    <Link
                      to={clientPath(client.parentClient.id)}
                      className="text-primary underline-offset-4 hover:underline"
                    >
                      {client.parentClient.displayName}
                    </Link>{' '}
                    <span className="font-mono text-xs text-muted-foreground">
                      {client.parentClient.clientCode}
                    </span>
                    {client.parentClient.state === 'archived' && (
                      <Badge variant="secondary" className="ml-2">
                        Closed
                      </Badge>
                    )}
                  </Detail>
                )}
                <Detail term="Created">{formatDateTime(client.createdAt)}</Detail>
                <Detail term="Last updated">{formatDateTime(client.updatedAt)}</Detail>
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>
                <h2 className="text-base font-semibold">Contacts</h2>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {client.contacts.length === 0 ? (
                <p className="text-sm text-muted-foreground">No contacts recorded.</p>
              ) : (
                <ul className="divide-y">
                  {client.contacts.map((contact) => (
                    <li key={contact.id} className="py-3 first:pt-0 last:pb-0">
                      <p className="flex items-center gap-2 text-sm font-medium">
                        {contact.name}
                        {contact.isPrimary && <Badge variant="outline">Primary</Badge>}
                      </p>
                      {contact.relationship !== null && (
                        <p className="text-sm text-muted-foreground">{contact.relationship}</p>
                      )}
                      {contact.email !== null && (
                        <p className="text-sm">
                          <a
                            className="text-primary underline-offset-4 hover:underline"
                            href={`mailto:${contact.email}`}
                          >
                            {contact.email}
                          </a>
                        </p>
                      )}
                      {contact.phone !== null && <p className="text-sm">{contact.phone}</p>}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>
                <h2 className="text-base font-semibold">Notes</h2>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {client.notes.length === 0 ? (
                <p className="text-sm text-muted-foreground">No notes.</p>
              ) : (
                <p className="text-sm whitespace-pre-wrap">{client.notes}</p>
              )}
            </CardContent>
          </Card>

          <AopLinksCard client={client} seesEveryClient={can('clients.read_all')} />

          {client.groupMembers.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>
                  <h2 className="text-base font-semibold">Group members</h2>
                </CardTitle>
                <p className="text-sm text-muted-foreground">
                  Clients linked to {client.displayName} as their parent client.
                </p>
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {client.groupMembers.map((member) => (
                    <li
                      key={member.id}
                      className="flex flex-wrap items-center gap-2 py-2 first:pt-0 last:pb-0"
                    >
                      <Link
                        to={clientPath(member.id)}
                        className="text-sm font-medium text-primary underline-offset-4 hover:underline"
                      >
                        {member.displayName}
                      </Link>
                      <span className="font-mono text-xs text-muted-foreground">
                        {member.clientCode}
                      </span>
                      {member.state === 'archived' && <Badge variant="secondary">Closed</Badge>}
                    </li>
                  ))}
                </ul>
                <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                  <Link
                    to={`${ROUTE_PATHS.clients}?group=${encodeURIComponent(client.id)}&state=all`}
                    className="text-primary underline-offset-4 hover:underline"
                  >
                    Group clients
                  </Link>
                  {CASE_READ_PERMISSIONS.some((permission) => can(permission)) && (
                    <Link
                      to={`${ROUTE_PATHS.cases}?group=${encodeURIComponent(client.id)}`}
                      className="text-primary underline-offset-4 hover:underline"
                    >
                      Group cases
                    </Link>
                  )}
                  {can('billing.read') && (
                    <Link
                      to={`${ROUTE_PATHS.invoices}?group=${encodeURIComponent(client.id)}`}
                      className="text-primary underline-offset-4 hover:underline"
                    >
                      Group billing
                    </Link>
                  )}
                </p>
              </CardContent>
            </Card>
          )}

          <ClientCasesCard clientId={client.id} archived={archived} />
          <InvoicesCard
            scope={{ kind: 'client', id: client.id }}
            archived={archived}
            groupHead={client.parentClient === null && client.groupMembers.length > 0}
          />

          {can('documents.read') && (
            <DocumentsPanel scope={{ kind: 'client', clientId: client.id }} readOnly={archived} />
          )}
        </div>

        <Card className="self-start">
          <CardHeader>
            <CardTitle>
              <h2 className="text-base font-semibold">Activity</h2>
            </CardTitle>
          </CardHeader>
          <CardContent>
            {activity === null || activity.length === 0 ? (
              <EmptyState title="No activity yet" />
            ) : (
              <ol aria-label="Client activity, newest first">
                {activity.map((event) => (
                  <ActivityEntry key={event.id} event={event} />
                ))}
              </ol>
            )}
            {activityCursor !== null && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-3"
                disabled={loadingActivity}
                aria-busy={loadingActivity}
                onClick={() => void loadMoreActivity()}
              >
                {loadingActivity ? 'Loading…' : 'Show older activity'}
              </Button>
            )}
          </CardContent>
        </Card>
      </div>

      <ClientStateDialog
        client={client}
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        onChanged={(updated) => void stateChanged(updated)}
        onConflict={(error) => void stateConflict(error)}
      />
    </section>
  );
}
