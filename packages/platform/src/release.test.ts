import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  githubOutputLines,
  parseReleaseTag,
  promotionCandidate,
  releaseNotes,
  splitTagList,
  type ReleaseTag,
} from './release.js';

function release(tag: string): ReleaseTag {
  const parsed = parseReleaseTag(tag);
  if (parsed === undefined) {
    throw new Error(`Invalid tag ${tag}`);
  }
  return parsed;
}

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('parseReleaseTag', () => {
  it('accepts a final release', () => {
    expect(parseReleaseTag('v1.2.3')).toEqual({
      tag: 'v1.2.3',
      version: '1.2.3',
      baseVersion: '1.2.3',
      prerelease: false,
    });
  });

  it('accepts a release candidate as a prerelease', () => {
    expect(parseReleaseTag('v1.2.3-rc.4')).toEqual({
      tag: 'v1.2.3-rc.4',
      version: '1.2.3-rc.4',
      baseVersion: '1.2.3',
      prerelease: true,
    });
  });

  it.each([
    '1.2.3',
    'v1.2',
    'v1.2.3.4',
    'v01.2.3',
    'v1.2.3-rc',
    'v1.2.3-rc.01',
    'v1.2.3-beta.1',
    'v1.2.3-rc.1+build',
    'v1.2.3 ',
    'vlatest',
  ])('rejects %j', (tag) => {
    expect(parseReleaseTag(tag)).toBeUndefined();
  });
});

const CHANGELOG = `# Changelog

## [Unreleased]

- Pending work.

## [1.3.0]

- Final notes.

## [1.2.0]

- Older.
`;

describe('releaseNotes', () => {
  it('requires a section of its own for a final release', () => {
    expect(releaseNotes(CHANGELOG, release('v1.3.0'))).toBe('- Final notes.');
    expect(releaseNotes(CHANGELOG, release('v1.4.0'))).toBeUndefined();
  });

  it('lets a candidate fall back to the final section, then Unreleased', () => {
    expect(releaseNotes(CHANGELOG, release('v1.3.0-rc.2'))).toBe('- Final notes.');
    expect(releaseNotes(CHANGELOG, release('v1.4.0-rc.1'))).toBe('- Pending work.');
    expect(releaseNotes('# Changelog\n', release('v1.4.0-rc.1'))).toBeUndefined();
  });

  it('finds notes for a candidate in the committed changelog', async () => {
    const changelog = await readFile(join(REPOSITORY_ROOT, 'CHANGELOG.md'), 'utf8');
    expect(releaseNotes(changelog, release('v0.1.0-rc.1'))).toBeTruthy();
  });
});

describe('githubOutputLines', () => {
  it('writes the outputs with a heredoc for the notes', () => {
    expect(githubOutputLines(release('v1.0.0-rc.1'), 'a\nb', 'EOF_x')).toBe(
      'tag=v1.0.0-rc.1\nversion=1.0.0-rc.1\nprerelease=true\nnotes<<EOF_x\na\nb\nEOF_x\n',
    );
  });

  it('adds the promoted candidate for a final release', () => {
    expect(githubOutputLines(release('v1.0.0'), 'a', 'EOF_x', release('v1.0.0-rc.2'))).toBe(
      'tag=v1.0.0\nversion=1.0.0\nprerelease=false\ncandidate_tag=v1.0.0-rc.2\ncandidate_version=1.0.0-rc.2\nnotes<<EOF_x\na\nEOF_x\n',
    );
  });

  it('refuses notes that contain the delimiter', () => {
    expect(() => githubOutputLines(release('v1.0.0'), 'x EOF_x', 'EOF_x')).toThrow();
  });
});

describe('promotionCandidate', () => {
  it('picks the highest candidate for the same version on the commit', () => {
    const tags = splitTagList('v1.2.0\nv1.2.0-rc.2\nv1.2.0-rc.10\nv1.2.0-rc.9\nv1.1.0-rc.12\n');
    expect(promotionCandidate(release('v1.2.0'), tags)?.tag).toBe('v1.2.0-rc.10');
  });

  it('finds no candidate when the commit has none for this version', () => {
    expect(promotionCandidate(release('v1.2.0'), ['v1.2.0'])).toBeUndefined();
    expect(promotionCandidate(release('v1.2.0'), ['v1.2.1-rc.1', 'v1.2.0-beta.1'])).toBeUndefined();
    expect(promotionCandidate(release('v1.2.0'), splitTagList(''))).toBeUndefined();
  });

  it('gives a candidate no candidate of its own', () => {
    expect(promotionCandidate(release('v1.2.0-rc.2'), ['v1.2.0-rc.1'])).toBeUndefined();
  });
});
