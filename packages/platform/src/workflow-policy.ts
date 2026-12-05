import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface WorkflowViolation {
  readonly file: string;
  readonly ruleId: string;
  readonly message: string;
}

export interface WorkflowPolicyResult {
  readonly check: 'workflow-policy';
  readonly ok: boolean;
  readonly workflows: readonly string[];
  readonly violations: readonly WorkflowViolation[];
}

const WORKFLOW_DIRECTORY = '.github/workflows';

const REQUIRED_WORKFLOWS = ['ci.yml', 'release.yml'];

/** The one workflow that publishes a release (TD-013). */
const RELEASE_WORKFLOW = 'release.yml';

const CI_REQUIRED_COMMANDS = [
  'pnpm install --frozen-lockfile',
  'pnpm typecheck',
  'pnpm lint',
  'pnpm test',
  'pnpm db:migrate:verify',
  'pnpm ci:secrets',
  'pnpm ci:workflows',
  'pnpm ci:config-posture',
  'pnpm build',
];

/** Write scopes no workflow may request. */
const FORBIDDEN_WRITE_PATTERN =
  /^\s+(?:actions|attestations|checks|deployments|discussions|issues|pages|pull-requests|repository-projects|security-events|statuses):\s*write\b/m;

/**
 * Write scopes only the release workflow may request, and only on its
 * publishing job: `contents` to create the GitHub Release, `packages` to push
 * the image, `id-token` for keyless cosign signing.
 */
const RELEASE_WRITE_PATTERN = /^\s+(?:contents|packages|id-token):\s*write\b/m;

const PINNED_ACTION_PATTERN = /^(?:v\d+(?:\.\d+){0,2}|[0-9a-f]{40})$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Commands that reach a server or a cluster. Installs are updated only by an
 * operator on the server (ADR 0018), so no workflow may connect to one.
 */
const SERVER_COMMANDS: readonly { label: string; pattern: RegExp }[] = [
  {
    label: 'ssh/scp/sftp/rsync',
    pattern: /(?<![\w./-])(?:ssh|ssh-keyscan|ssh-add|scp|sftp|rsync|sshpass)(?![\w-])/,
  },
  { label: 'kubectl/helm', pattern: /(?<![\w./-])(?:kubectl|helm)(?![\w-])/ },
  { label: 'a remote Docker host', pattern: /\bDOCKER_HOST\b|\bdocker\s+(?:-H|--host)\b/ },
  { label: 'a Docker context', pattern: /\bdocker\s+context\b/ },
  { label: 'wrangler', pattern: /(?<![\w./-])wrangler(?![\w-])/ },
];

/** Actions that open a shell, copy files or deploy to a server or hosting provider. */
const SERVER_ACTION_PATTERN =
  /(?:ssh|scp|sftp|rsync|kube|helm|ansible|terraform|wrangler|cloudflare|deploy|remote)/i;

/** Secret names that would hold a server or database credential. */
const SERVER_SECRET_PATTERN =
  /(?:SSH|HOST|SERVER|DEPLOY|DATABASE_URL|KUBE|CLOUDFLARE|PRIVATE_KEY|PASSWORD)/i;

/** Removes YAML comments so prose about a forbidden tool is not flagged. */
function withoutComments(content: string): string {
  return content
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, '$1'))
    .join('\n');
}

/** The body of the top-level `permissions:` block. */
function topLevelPermissions(content: string): string {
  const match = /^permissions:[^\n]*\n((?:[ \t]+[^\n]*\n?)*)/m.exec(content);
  const inline = /^permissions:\s*(\S[^\n]*)$/m.exec(content)?.[1] ?? '';
  return `${inline}\n${match?.[1] ?? ''}`;
}

/** The `on:` block of a workflow. */
function triggerBlock(content: string): string {
  const match = /^on:[^\n]*\n((?:[ \t]+[^\n]*\n?|\s*\n)*)/m.exec(content);
  return match?.[1] ?? /^on:\s*(\S[^\n]*)$/m.exec(content)?.[1] ?? '';
}

function hasPullRequestTrigger(content: string): boolean {
  return /^\s{2,8}pull_request\s*:/m.test(content);
}

function hasEnvironment(content: string, name?: string): boolean {
  if (name === undefined) {
    return /^\s*environment:/m.test(content);
  }
  return new RegExp(`environment:\\s*\\n\\s+name:\\s*${name}\\b`).test(content);
}

function runsCommand(content: string, command: string): boolean {
  return content.split('\n').some((line) => {
    const match = /^\s*(?:-\s*)?run:\s*(.+)$/.exec(line);
    if (match?.[1] === undefined) {
      return false;
    }
    const run = match[1].trim();
    return run === command || run.startsWith(`${command} `);
  });
}

/** Like `runsCommand`, but also finds the command inside a multi-line `run: |` block. */
function invokesCommand(content: string, command: string): boolean {
  return (
    runsCommand(content, command) ||
    content.split('\n').some((line) => {
      const trimmed = line.trim();
      return trimmed === command || trimmed.startsWith(`${command} `);
    })
  );
}

function usesReferences(content: string): string[] {
  return [...content.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)]
    .map((match) => match[1])
    .filter((reference): reference is string => reference !== undefined);
}

function violationsForWorkflow(file: string, content: string): WorkflowViolation[] {
  const violations: WorkflowViolation[] = [];
  const add = (ruleId: string, message: string): void => {
    violations.push({ file, ruleId, message });
  };

  if (content.includes('pull_request_target')) {
    add('PR_TARGET_FORBIDDEN', 'pull_request_target is forbidden: it exposes repository secrets.');
  }

  if (!/^permissions:/m.test(content)) {
    add('PERMISSIONS_MISSING', 'Every workflow must declare top-level read-only permissions.');
  }

  if (/write\b|write-all/.test(topLevelPermissions(content))) {
    add(
      'TOP_LEVEL_WRITE_PERMISSION',
      'Top-level permissions must be read-only; grant a write scope on the one job that needs it.',
    );
  }

  if (FORBIDDEN_WRITE_PATTERN.test(content) || content.includes('write-all')) {
    add('WRITE_PERMISSION', 'Workflows must not request write permissions they do not need.');
  }

  if (file !== RELEASE_WORKFLOW && RELEASE_WRITE_PATTERN.test(content)) {
    add(
      'WRITE_PERMISSION',
      'Only release.yml may request contents, packages or id-token write permissions.',
    );
  }

  const code = withoutComments(content);
  for (const command of SERVER_COMMANDS) {
    if (command.pattern.test(code)) {
      add(
        'SERVER_ACCESS_FORBIDDEN',
        `Workflows must not connect to a server or install (found ${command.label}).`,
      );
    }
  }

  for (const reference of usesReferences(content)) {
    if (!reference.startsWith('./') && SERVER_ACTION_PATTERN.test(reference.split('@')[0] ?? '')) {
      add(
        'SERVER_ACTION_FORBIDDEN',
        `Action "${reference}" reaches a server or hosting provider; workflows only publish releases.`,
      );
    }
  }

  for (const match of content.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g)) {
    const name = match[1] ?? '';
    if (SERVER_SECRET_PATTERN.test(name)) {
      add(
        'SERVER_SECRET_FORBIDDEN',
        `Secret "${name}" looks like a server or database credential; no workflow may hold one.`,
      );
    }
  }

  for (const reference of usesReferences(content)) {
    if (reference.startsWith('./') || reference.startsWith('docker://')) {
      continue;
    }
    const separator = reference.lastIndexOf('@');
    const ref = separator === -1 ? '' : reference.slice(separator + 1);
    if (!PINNED_ACTION_PATTERN.test(ref)) {
      add(
        'ACTION_NOT_PINNED',
        `Action "${reference}" must use a version tag or commit SHA, not a floating ref.`,
      );
    }
  }

  const hasSecrets = /\bsecrets\.[A-Za-z0-9_]+/.test(content);
  const pullRequestBuild = hasPullRequestTrigger(content);

  if (pullRequestBuild && hasEnvironment(content)) {
    add(
      'PR_ENVIRONMENT_FORBIDDEN',
      'A pull_request workflow must not enter a protected environment.',
    );
  }

  if (pullRequestBuild && hasSecrets) {
    add(
      'PR_SECRET_FORBIDDEN',
      'A pull_request workflow must not read repository or environment secrets.',
    );
  }

  if (!pullRequestBuild && hasSecrets && !hasEnvironment(content)) {
    add(
      'SECRETS_REQUIRE_ENVIRONMENT',
      'A workflow that reads secrets must run inside a protected environment.',
    );
  }

  if (/^\s{2}workflow_run\s*:/m.test(content)) {
    const guarded =
      /workflow_run\.event\s*==\s*'push'/.test(content) &&
      /workflow_run\.head_branch\s*==\s*'main'/.test(content) &&
      /workflow_run\.conclusion\s*==\s*'success'/.test(content);
    if (!guarded) {
      add(
        'WORKFLOW_RUN_UNGUARDED',
        'workflow_run deployments must require a successful push run on main.',
      );
    }
  }

  if (content.includes('inputs.ref') && !content.includes('[0-9a-f]{40}')) {
    add(
      'DEPLOY_REF_UNVALIDATED',
      'A manually supplied deployment ref must be validated as a full commit SHA.',
    );
  }

  return violations;
}

/**
 * The release workflow (TD-013): runs only on a version tag, validates the tag
 * shape, passes the full CI gate, signs the pushed image keylessly, promotes a
 * candidate's digest to the final tag instead of rebuilding, and publishes a
 * GitHub Release. It needs no stored secret at all.
 */
function releaseWorkflowViolations(file: string, content: string): WorkflowViolation[] {
  const violations: WorkflowViolation[] = [];
  const add = (ruleId: string, message: string): void => {
    violations.push({ file, ruleId, message });
  };
  const triggers = triggerBlock(content);
  const code = withoutComments(content);

  const tagOnly =
    /^\s+push\s*:/m.test(triggers) &&
    /^\s+tags\s*:/m.test(triggers) &&
    /['"]?v\*['"]?/.test(triggers) &&
    !/^\s+(?:branches|branches-ignore|paths)\s*:/m.test(triggers) &&
    !/^\s+(?:pull_request|pull_request_target|workflow_dispatch|workflow_run|schedule|repository_dispatch|release)\s*:/m.test(
      triggers,
    );
  if (!tagOnly) {
    add('RELEASE_TRIGGER', 'release.yml must run only on pushed v* tags.');
  }
  if (!invokesCommand(code, 'pnpm ci:release-tag')) {
    add(
      'RELEASE_TAG_VALIDATION_MISSING',
      'release.yml must validate the tag with pnpm ci:release-tag.',
    );
  }
  if (
    !/uses:\s*\.\/\.github\/workflows\/ci\.yml\b/.test(code) &&
    !invokesCommand(code, 'pnpm verify')
  ) {
    add('RELEASE_GATE_MISSING', 'release.yml must pass the CI gate before publishing.');
  }
  // A plain `docker push`, or a multi-platform `docker buildx build ... --push`.
  const pushesImage =
    /\bdocker\s+push\b/.test(code) ||
    /\bdocker\s+buildx\s+build\b(?:[^\n]*\\\n)*[^\n]*--push\b/.test(code);
  if (!/\bghcr\.io\//.test(code) || !pushesImage) {
    add('RELEASE_REGISTRY_MISSING', 'release.yml must push the image to ghcr.io.');
  }
  if (!/\bdocker\s+buildx\s+imagetools\s+create\b/.test(code)) {
    add(
      'RELEASE_PROMOTION_MISSING',
      'release.yml must promote the tested candidate digest to a final tag (docker buildx imagetools create), not rebuild it.',
    );
  }
  if (!/\bcosign\s+sign\b/.test(code) || !/\bcosign\s+verify\b/.test(code)) {
    add(
      'RELEASE_SIGNING_MISSING',
      'release.yml must sign the pushed image with cosign and verify it.',
    );
  }
  if (/\bcosign\s+sign\b[^\n]*--key\b/.test(code)) {
    add('RELEASE_SIGNING_KEY_FORBIDDEN', 'Release signing is keyless; no signing key may be used.');
  }
  if (!/\bgh\s+release\s+create\b/.test(code)) {
    add('RELEASE_PUBLISH_MISSING', 'release.yml must publish a GitHub Release.');
  }
  if (/\bsecrets\./.test(code)) {
    add(
      'RELEASE_SECRET_FORBIDDEN',
      'release.yml must use only the job token and OIDC, never a stored secret.',
    );
  }
  for (const reference of usesReferences(content)) {
    if (reference.startsWith('./')) {
      continue;
    }
    const ref = reference.slice(reference.lastIndexOf('@') + 1);
    if (!COMMIT_SHA_PATTERN.test(ref)) {
      add(
        'RELEASE_ACTION_NOT_SHA_PINNED',
        `Action "${reference}" in the release workflow must be pinned to a full commit SHA.`,
      );
    }
  }
  return violations;
}

function workflowSpecificViolations(file: string, content: string): WorkflowViolation[] {
  const violations: WorkflowViolation[] = [];
  const add = (ruleId: string, message: string): void => {
    violations.push({ file, ruleId, message });
  };

  if (file === 'ci.yml') {
    for (const command of CI_REQUIRED_COMMANDS) {
      if (!runsCommand(content, command)) {
        add('CI_STEP_MISSING', `Required CI command is missing: ${command}.`);
      }
    }
    if (hasEnvironment(content)) {
      add(
        'CI_ENVIRONMENT_FORBIDDEN',
        'The pull-request CI workflow must not enter an environment.',
      );
    }
    if (/\bsecrets\./.test(content)) {
      add(
        'CI_SECRET_FORBIDDEN',
        'The CI workflow must run without repository or environment secrets.',
      );
    }
  }

  if (file === RELEASE_WORKFLOW) {
    violations.push(...releaseWorkflowViolations(file, content));
  }

  return violations;
}

/** Evaluates one workflow file against the TaxDesk CI security policy. */
export function evaluateWorkflowPolicy(file: string, content: string): WorkflowViolation[] {
  return [...violationsForWorkflow(file, content), ...workflowSpecificViolations(file, content)];
}

/**
 * Evaluates every committed workflow and verifies that the required CI and
 * deployment workflows exist. This is the automated proof that pull-request
 * builds cannot read production secrets.
 */
export async function evaluateRepositoryWorkflows(root: string): Promise<WorkflowPolicyResult> {
  const directory = join(root, WORKFLOW_DIRECTORY);
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch {
    return {
      check: 'workflow-policy',
      ok: false,
      workflows: [],
      violations: [
        {
          file: WORKFLOW_DIRECTORY,
          ruleId: 'WORKFLOWS_MISSING',
          message: 'No workflow directory exists.',
        },
      ],
    };
  }

  const workflows = entries
    .filter((entry) => entry.endsWith('.yml') || entry.endsWith('.yaml'))
    .sort();
  const violations: WorkflowViolation[] = [];

  for (const required of REQUIRED_WORKFLOWS) {
    if (!workflows.includes(required)) {
      violations.push({
        file: WORKFLOW_DIRECTORY,
        ruleId: 'REQUIRED_WORKFLOW_MISSING',
        message: `Required workflow is missing: ${required}.`,
      });
    }
  }

  for (const workflow of workflows) {
    const content = await readFile(join(directory, workflow), 'utf8');
    violations.push(...evaluateWorkflowPolicy(workflow, content));
  }

  return {
    check: 'workflow-policy',
    ok: violations.length === 0,
    workflows,
    violations,
  };
}
