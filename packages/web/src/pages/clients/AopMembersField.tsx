import { useState } from 'react';
import { Link } from 'react-router';
import { LoaderCircle, Plus, Search, Trash2 } from 'lucide-react';
import {
  CLIENT_LIMITS,
  aopSharesNeedWarning,
  formatSharePercent,
  parseSharePercent,
  type ClientListItem,
  type ClientState,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { listClients } from '../../client-api.js';
import { InfoNotice } from '../../components/feedback.js';
import { clientPath } from '../../routes.js';

/** One row of the AOP member editor (TD-208). `share` is the typed percentage. */
export interface MemberDraft {
  readonly clientId: string;
  readonly displayName: string;
  readonly clientCode: string;
  readonly state: ClientState;
  share: string;
}

export function memberShareText(shareBasisPoints: number | null): string {
  return shareBasisPoints === null ? '' : formatSharePercent(shareBasisPoints).replace('%', '');
}

/**
 * The typed share as basis points: `null` for an empty share, `undefined`
 * when the text is not a percentage with at most two decimal places.
 */
export function memberShareBasisPoints(share: string): number | null | undefined {
  if (share.trim().length === 0) {
    return null;
  }
  return parseSharePercent(share) ?? undefined;
}

/**
 * "Members" on an AOP's edit form (TD-208). Staff search for active
 * individual clients and add them, with an optional profit share each. The
 * shares warn when they do not total 100% but never block saving. The server
 * re-checks every rule.
 */
export function AopMembersField({
  members,
  errors,
  onChange,
}: {
  members: readonly MemberDraft[];
  errors: Readonly<Record<string, string>>;
  onChange: (members: MemberDraft[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<readonly ClientListItem[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const parsedShares = members.map((member) => memberShareBasisPoints(member.share));
  const shares = aopSharesNeedWarning(
    parsedShares.map((share) => (share === undefined ? null : share)),
  );
  const full = members.length >= CLIENT_LIMITS.aopMembersMax;
  const listError = errors['members'];

  async function search(): Promise<void> {
    setSearching(true);
    setSearchError(null);
    try {
      const found = await listClients({
        q: query,
        type: 'individual',
        state: 'active',
        limit: 20,
      });
      setResults(found.clients);
    } catch {
      setSearchError('Could not search clients. Try again.');
    } finally {
      setSearching(false);
    }
  }

  function update(index: number, share: string): void {
    onChange(
      members.map((member, position) => (position === index ? { ...member, share } : member)),
    );
  }

  return (
    <FieldSet>
      <FieldLegend>Members</FieldLegend>
      <FieldDescription>
        Individual clients who are members of this AOP, with an optional profit share. Up to{' '}
        {String(CLIENT_LIMITS.aopMembersMax)} members.
      </FieldDescription>
      {listError !== undefined && <FieldError id="client-members-error">{listError}</FieldError>}

      {members.length === 0 ? (
        <p className="text-sm text-muted-foreground">No members linked.</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {members.map((member, index) => {
            const id = `client-members-${String(index)}-shareBasisPoints`;
            const error = errors[`members.${String(index)}.shareBasisPoints`];
            return (
              <li key={member.clientId} className="flex flex-wrap items-end gap-3 p-3">
                <div className="min-w-48 flex-1">
                  <Link
                    to={clientPath(member.clientId)}
                    className="text-sm font-medium text-primary underline-offset-4 hover:underline"
                  >
                    {member.displayName}
                  </Link>{' '}
                  <span className="font-mono text-xs text-muted-foreground">
                    {member.clientCode}
                  </span>
                  {member.state === 'archived' && (
                    <Badge variant="secondary" className="ml-2">
                      Archived
                    </Badge>
                  )}
                </div>
                <Field className="w-36" data-invalid={error === undefined ? undefined : true}>
                  <FieldLabel htmlFor={id}>
                    Share (%)<span className="sr-only"> for {member.displayName}</span>
                  </FieldLabel>
                  <Input
                    id={id}
                    inputMode="decimal"
                    autoComplete="off"
                    maxLength={7}
                    placeholder="Optional"
                    value={member.share}
                    {...(error === undefined
                      ? {}
                      : { 'aria-invalid': true as const, 'aria-describedby': `${id}-error` })}
                    onChange={(event) => {
                      update(index, event.target.value);
                    }}
                  />
                  {error !== undefined && <FieldError id={`${id}-error`}>{error}</FieldError>}
                </Field>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    onChange(members.filter((_, position) => position !== index));
                  }}
                >
                  <Trash2 aria-hidden="true" />
                  Remove {member.displayName}
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      {shares.warn && (
        <InfoNotice tone="warning">
          The shares entered add up to {formatSharePercent(shares.totalBasisPoints)}, not 100%. You
          can still save, for example when some members are not clients of the firm.
        </InfoNotice>
      )}

      {full ? (
        <p className="text-sm text-muted-foreground">
          This AOP has the most members allowed. Remove one to add another.
        </p>
      ) : (
        <div className="space-y-3 rounded-lg border p-3">
          <Field>
            <FieldLabel htmlFor="client-member-search">Find an individual client to add</FieldLabel>
            <div className="flex flex-wrap gap-2">
              <Input
                id="client-member-search"
                type="search"
                className="max-w-sm"
                autoComplete="off"
                maxLength={CLIENT_LIMITS.searchMax}
                placeholder="Name, client code, or CNIC"
                {...(listError === undefined
                  ? {}
                  : {
                      'aria-invalid': true as const,
                      'aria-describedby': 'client-members-error',
                    })}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
                onKeyDown={(event) => {
                  // Enter searches instead of submitting the whole client form.
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void search();
                  }
                }}
              />
              <Button
                type="button"
                variant="outline"
                disabled={searching}
                aria-busy={searching}
                onClick={() => void search()}
              >
                {searching ? (
                  <LoaderCircle aria-hidden="true" className="animate-spin" />
                ) : (
                  <Search aria-hidden="true" />
                )}
                Search
              </Button>
            </div>
            <FieldDescription>Only active individual clients can be added.</FieldDescription>
          </Field>
          {searchError !== null && <p className="text-sm text-destructive">{searchError}</p>}
          {results !== null && (
            <div role="status" aria-live="polite">
              {results.length === 0 ? (
                <p className="text-sm text-muted-foreground">No active individual clients found.</p>
              ) : (
                <ul className="divide-y" aria-label="Search results">
                  {results.map((result) => {
                    const added = members.some((member) => member.clientId === result.id);
                    return (
                      <li key={result.id} className="flex flex-wrap items-center gap-2 py-2">
                        <span className="text-sm font-medium">{result.displayName}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {result.clientCode}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="ml-auto"
                          disabled={added}
                          onClick={() => {
                            onChange([
                              ...members,
                              {
                                clientId: result.id,
                                displayName: result.displayName,
                                clientCode: result.clientCode,
                                state: result.state,
                                share: '',
                              },
                            ]);
                          }}
                        >
                          <Plus aria-hidden="true" />
                          {added ? 'Added' : `Add ${result.displayName}`}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </FieldSet>
  );
}
