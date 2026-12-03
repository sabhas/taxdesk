import { Link } from 'react-router';
import {
  aopSharesNeedWarning,
  formatSharePercent,
  type Client,
  type ClientAopLink,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoNotice } from '../../components/feedback.js';
import { clientPath } from '../../routes.js';

function LinkList({ links }: { links: readonly ClientAopLink[] }) {
  return (
    <ul className="divide-y">
      {links.map((link) => (
        <li key={link.id} className="flex flex-wrap items-center gap-2 py-2 first:pt-0 last:pb-0">
          <Link
            to={clientPath(link.id)}
            className="text-sm font-medium text-primary underline-offset-4 hover:underline"
          >
            {link.displayName}
          </Link>
          <span className="font-mono text-xs text-muted-foreground">{link.clientCode}</span>
          {link.state === 'archived' && <Badge variant="secondary">Archived</Badge>}
          <span className="ml-auto text-sm tabular-nums">
            {link.shareBasisPoints === null ? (
              <span className="text-muted-foreground">No share recorded</span>
            ) : (
              <>
                <span className="sr-only">Share </span>
                {formatSharePercent(link.shareBasisPoints)}
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * TD-208: an AOP's "Members" and an individual's "AOPs". Both lists show only
 * clients the signed-in user can see. The share total is shown only to users
 * who see every client, because a partial list would give a wrong total.
 */
export function AopLinksCard({
  client,
  seesEveryClient,
}: {
  client: Client;
  seesEveryClient: boolean;
}) {
  if (client.type === 'company') {
    return null;
  }
  if (client.type === 'aop') {
    const shares = aopSharesNeedWarning(client.aopMembers.map((member) => member.shareBasisPoints));
    const anyShare = client.aopMembers.some((member) => member.shareBasisPoints !== null);
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-base font-semibold">Members</h2>
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            Individual clients who are members of this AOP. Change them from Edit.
          </p>
        </CardHeader>
        <CardContent className="space-y-3">
          {client.aopMembers.length === 0 ? (
            <p className="text-sm text-muted-foreground">No members linked.</p>
          ) : (
            <LinkList links={client.aopMembers} />
          )}
          {seesEveryClient && anyShare && (
            <p className="text-sm">
              Shares recorded:{' '}
              <span className="tabular-nums">{formatSharePercent(shares.totalBasisPoints)}</span>
            </p>
          )}
          {seesEveryClient && shares.warn && (
            <InfoNotice tone="warning">
              The recorded shares do not add up to 100%. Members who are not clients of the firm are
              not listed, so this can be correct.
            </InfoNotice>
          )}
        </CardContent>
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="text-base font-semibold">AOPs</h2>
        </CardTitle>
        <p className="text-sm text-muted-foreground">
          AOPs this client is a member of. Change them from the AOP’s Edit page.
        </p>
      </CardHeader>
      <CardContent>
        {client.aopMemberships.length === 0 ? (
          <p className="text-sm text-muted-foreground">Not a member of any AOP.</p>
        ) : (
          <LinkList links={client.aopMemberships} />
        )}
      </CardContent>
    </Card>
  );
}
