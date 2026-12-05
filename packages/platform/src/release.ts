/**
 * Release tag and changelog rules (TD-013). The release workflow calls these
 * through `pnpm ci:release-tag` so the rules are tested here, not in shell.
 */

export interface ReleaseTag {
  /** The pushed tag, e.g. `v1.2.0-rc.1`. */
  readonly tag: string;
  /** The version without the `v`, e.g. `1.2.0-rc.1`. It is the image tag. */
  readonly version: string;
  /** The final version a candidate leads to, e.g. `1.2.0`. */
  readonly baseVersion: string;
  /** True for a release candidate (`-rc.N`), published as a GitHub prerelease. */
  readonly prerelease: boolean;
}

const NUMBER = '(?:0|[1-9][0-9]*)';
const TAG_PATTERN = new RegExp(`^v(${NUMBER}\\.${NUMBER}\\.${NUMBER})(?:-rc\\.(${NUMBER}))?$`);

/**
 * Accepts exactly `vX.Y.Z` (a final release) and `vX.Y.Z-rc.N` (a release
 * candidate). Every other shape (`v1.2`, `v1.2.3-beta`, `1.2.3`, leading zeros)
 * is rejected so an image tag is always one of those two forms.
 */
export function parseReleaseTag(tag: string): ReleaseTag | undefined {
  const match = TAG_PATTERN.exec(tag);
  if (match?.[1] === undefined) {
    return undefined;
  }
  const prerelease = match[2] !== undefined;
  return {
    tag,
    version: tag.slice(1),
    baseVersion: match[1],
    prerelease,
  };
}

/** Returns the body of a `## [heading]` section, or undefined if it is absent or empty. */
function changelogSection(changelog: string, heading: string): string | undefined {
  const lines = changelog.split('\n');
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = lines.findIndex((line) => new RegExp(`^##\\s+\\[${escaped}\\]`).test(line));
  if (start === -1) {
    return undefined;
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line));
  const body = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
  return body.length === 0 ? undefined : body;
}

/**
 * The release notes for a tag, taken from `CHANGELOG.md`. A final release
 * needs its own `## [X.Y.Z]` section, so a release is never published without
 * notes. A candidate uses `## [X.Y.Z-rc.N]`, else `## [X.Y.Z]`, else
 * `## [Unreleased]`, because the final section is usually written while the
 * candidates are on vendor staging.
 */
export function releaseNotes(changelog: string, release: ReleaseTag): string | undefined {
  if (!release.prerelease) {
    return changelogSection(changelog, release.version);
  }
  return (
    changelogSection(changelog, release.version) ??
    changelogSection(changelog, release.baseVersion) ??
    changelogSection(changelog, 'Unreleased')
  );
}

/** The `N` of a `vX.Y.Z-rc.N` tag. */
function candidateNumber(release: ReleaseTag): number | undefined {
  if (!release.prerelease) {
    return undefined;
  }
  return Number(release.version.slice(release.baseVersion.length + '-rc.'.length));
}

/**
 * The candidate a final release promotes (TD-013). A final `vX.Y.Z` tag never
 * rebuilds the image: it re-tags and re-signs the image of the latest
 * `vX.Y.Z-rc.N` tagged on the same commit, the one proven on vendor staging.
 * `tagsAtCommit` is the output of `git tag --points-at <commit>` (any
 * whitespace-separated list). Returns the candidate with the highest `N`, or
 * undefined when the commit carries no candidate for this version. A candidate
 * tag has no candidate of its own.
 */
export function promotionCandidate(
  release: ReleaseTag,
  tagsAtCommit: readonly string[],
): ReleaseTag | undefined {
  if (release.prerelease) {
    return undefined;
  }
  let best: { tag: ReleaseTag; number: number } | undefined;
  for (const raw of tagsAtCommit) {
    const candidate = parseReleaseTag(raw.trim());
    const number = candidate === undefined ? undefined : candidateNumber(candidate);
    if (
      candidate !== undefined &&
      number !== undefined &&
      candidate.baseVersion === release.version &&
      (best === undefined || number > best.number)
    ) {
      best = { tag: candidate, number };
    }
  }
  return best?.tag;
}

/** Splits `git tag --points-at` output into tag names. */
export function splitTagList(text: string): string[] {
  return text.split(/\s+/).filter((tag) => tag.length > 0);
}

/**
 * Lines for `$GITHUB_OUTPUT`. The notes use a heredoc delimiter that does not
 * occur in them, so changelog text can never inject another output.
 */
export function githubOutputLines(
  release: ReleaseTag,
  notes: string,
  delimiter: string,
  candidate?: ReleaseTag,
): string {
  if (notes.includes(delimiter)) {
    throw new Error('The output delimiter occurs in the release notes.');
  }
  return [
    `tag=${release.tag}`,
    `version=${release.version}`,
    `prerelease=${String(release.prerelease)}`,
    ...(candidate === undefined
      ? []
      : [`candidate_tag=${candidate.tag}`, `candidate_version=${candidate.version}`]),
    `notes<<${delimiter}`,
    notes,
    delimiter,
    '',
  ].join('\n');
}
