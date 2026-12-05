import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluateRepositoryWorkflows, evaluateWorkflowPolicy } from './workflow-policy.js';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const WORKFLOW_DIRECTORY = join(REPOSITORY_ROOT, '.github/workflows');

function ruleIds(file: string, content: string): string[] {
  return evaluateWorkflowPolicy(file, content).map((violation) => violation.ruleId);
}

const SAFE_PULL_REQUEST_WORKFLOW = [
  'name: CI',
  'on:',
  '  pull_request:',
  'permissions:',
  '  contents: read',
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@v4',
  '      - run: pnpm test',
  '',
].join('\n');

describe('evaluateWorkflowPolicy', () => {
  it('accepts a read-only pull-request workflow with no secrets or environment', () => {
    expect(evaluateWorkflowPolicy('sample.yml', SAFE_PULL_REQUEST_WORKFLOW)).toEqual([]);
  });

  it('rejects pull_request_target', () => {
    expect(
      ruleIds(
        'bad.yml',
        SAFE_PULL_REQUEST_WORKFLOW.replace('pull_request:', 'pull_request_target:'),
      ),
    ).toContain('PR_TARGET_FORBIDDEN');
  });

  it('rejects a pull-request workflow that enters an environment', () => {
    const content = SAFE_PULL_REQUEST_WORKFLOW.replace(
      '    runs-on: ubuntu-latest',
      '    environment: production\n    runs-on: ubuntu-latest',
    );
    expect(ruleIds('bad.yml', content)).toContain('PR_ENVIRONMENT_FORBIDDEN');
  });

  it('rejects a pull-request workflow that reads secrets', () => {
    const content = SAFE_PULL_REQUEST_WORKFLOW.replace(
      '      - run: pnpm test',
      '      - run: pnpm test\n      - run: echo ${{ secrets.PRODUCTION_DATABASE_URL }}',
    );
    expect(ruleIds('bad.yml', content)).toContain('PR_SECRET_FORBIDDEN');
  });

  it('rejects missing permissions and write permissions', () => {
    const missing = SAFE_PULL_REQUEST_WORKFLOW.replace('permissions:\n  contents: read\n', '');
    expect(ruleIds('bad.yml', missing)).toContain('PERMISSIONS_MISSING');

    const write = SAFE_PULL_REQUEST_WORKFLOW.replace(
      '  contents: read',
      '  contents: read\n  packages: write',
    );
    expect(ruleIds('bad.yml', write)).toContain('WRITE_PERMISSION');
  });

  it('rejects floating action refs', () => {
    const content = SAFE_PULL_REQUEST_WORKFLOW.replace(
      'actions/checkout@v4',
      'actions/checkout@main',
    );
    expect(ruleIds('bad.yml', content)).toContain('ACTION_NOT_PINNED');
  });

  it('requires secrets to run inside a protected environment off pull requests', () => {
    const content = [
      'name: Deploy',
      'on:',
      '  push:',
      '    branches: [main]',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  deploy:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo ${{ secrets.STAGING_DATABASE_URL }}',
      '',
    ].join('\n');
    expect(ruleIds('bad.yml', content)).toContain('SECRETS_REQUIRE_ENVIRONMENT');
  });

  it('rejects an unguarded workflow_run deployment', () => {
    const content = [
      'name: Deploy',
      'on:',
      '  workflow_run:',
      '    workflows: [CI]',
      '    types: [completed]',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  deploy:',
      '    environment:',
      '      name: staging',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo ${{ secrets.STAGING_DATABASE_URL }}',
      '',
    ].join('\n');
    expect(ruleIds('bad.yml', content)).toContain('WORKFLOW_RUN_UNGUARDED');
  });

  it('requires a manually supplied deploy ref to be a full commit SHA', () => {
    const content = [
      'name: Deploy',
      'on:',
      '  workflow_dispatch:',
      '    inputs:',
      '      ref:',
      '        required: false',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  deploy:',
      '    environment:',
      '      name: staging',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo ${{ inputs.ref }} ${{ secrets.STAGING_DATABASE_URL }}',
      '',
    ].join('\n');
    expect(ruleIds('bad.yml', content)).toContain('DEPLOY_REF_UNVALIDATED');
  });
});

function workflow(lines: readonly string[]): string {
  return [...lines, ''].join('\n');
}

/** A tag-triggered release that satisfies every release rule. */
const RELEASE = workflow([
  'name: Release',
  'on:',
  '  push:',
  '    tags:',
  "      - 'v*'",
  'permissions:',
  '  contents: read',
  'jobs:',
  '  tag:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  `      - uses: actions/checkout@${'a'.repeat(40)} # v4`,
  '      - run: pnpm ci:release-tag',
  '  gate:',
  '    needs: tag',
  '    uses: ./.github/workflows/ci.yml',
  '  publish:',
  '    needs: [tag, gate]',
  '    runs-on: ubuntu-latest',
  '    permissions:',
  '      contents: write',
  '      packages: write',
  '      id-token: write',
  '    steps:',
  '      - run: |',
  '          docker build -t ghcr.io/vendor/taxdesk:1.0.0 .',
  '          docker push ghcr.io/vendor/taxdesk:1.0.0',
  '          docker buildx imagetools create --tag ghcr.io/vendor/taxdesk:1.0.0 ghcr.io/vendor/taxdesk@sha256:abc',
  '          cosign sign --yes ghcr.io/vendor/taxdesk@sha256:abc',
  '          cosign verify ghcr.io/vendor/taxdesk@sha256:abc',
  '          gh release create v1.0.0 bundle.tar.gz',
  '        env:',
  '          GH_TOKEN: ${{ github.token }}',
]);

describe('server access rules (TD-013)', () => {
  const tagWorkflow = (step: string): string =>
    workflow([
      'name: Bad',
      'on:',
      '  push:',
      '    branches: [main]',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  bad:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      step,
    ]);

  it.each([
    ['ssh', '      - run: ssh deploy@firm.example.test taxdesk upgrade 1.0.0'],
    ['scp', '      - run: scp bundle.tar.gz deploy@firm.example.test:/opt/taxdesk'],
    ['rsync', '      - run: rsync -a deploy/ firm.example.test:/opt/taxdesk/'],
    ['sshpass', '      - run: sshpass -p x ssh firm'],
    ['ssh-keyscan', '      - run: ssh-keyscan firm.example.test >> ~/.ssh/known_hosts'],
    ['docker -H', '      - run: docker -H ssh://firm.example.test compose up -d'],
    ['DOCKER_HOST', '      - run: DOCKER_HOST=tcp://firm:2376 docker ps'],
    ['docker context', '      - run: docker context use firm'],
    ['kubectl', '      - run: kubectl apply -f deploy.yaml'],
    ['wrangler', '      - run: pnpm exec wrangler deploy'],
  ])('rejects a step that runs %s', (_label, step) => {
    expect(ruleIds('bad.yml', tagWorkflow(step))).toContain('SERVER_ACCESS_FORBIDDEN');
  });

  it('ignores a forbidden tool named only in a comment', () => {
    expect(
      ruleIds('ok.yml', tagWorkflow('      # never ssh to an install\n      - run: pnpm test')),
    ).toEqual([]);
  });

  it.each([
    'webfactory/ssh-agent@v0.9.0',
    'appleboy/ssh-action@v1.0.0',
    'appleboy/scp-action@v0.1.7',
    'cloudflare/wrangler-action@v3',
    'burnett01/rsync-deployments@v7',
  ])('rejects the %s action', (action) => {
    expect(ruleIds('bad.yml', tagWorkflow(`      - uses: ${action}`))).toContain(
      'SERVER_ACTION_FORBIDDEN',
    );
  });

  it.each([
    'FIRM_SSH_KEY',
    'STAGING_HOST',
    'SERVER_PASSWORD',
    'DEPLOY_TOKEN',
    'STAGING_DATABASE_URL',
    'CLOUDFLARE_API_TOKEN',
  ])('rejects the server credential secret %s', (name) => {
    const content = tagWorkflow(`      - run: echo "\${{ secrets.${name} }}"`).replace(
      '    runs-on: ubuntu-latest',
      '    environment: staging\n    runs-on: ubuntu-latest',
    );
    expect(ruleIds('bad.yml', content)).toContain('SERVER_SECRET_FORBIDDEN');
  });

  it('allows publishing permissions only in release.yml, never at the top level', () => {
    expect(evaluateWorkflowPolicy('release.yml', RELEASE)).toEqual([]);
    expect(ruleIds('other.yml', RELEASE)).toContain('WRITE_PERMISSION');
    const topLevel = RELEASE.replace(
      'permissions:\n  contents: read\n',
      'permissions:\n  contents: read\n  packages: write\n',
    );
    expect(ruleIds('release.yml', topLevel)).toContain('TOP_LEVEL_WRITE_PERMISSION');
    const issues = RELEASE.replace(
      '      id-token: write\n',
      '      id-token: write\n      issues: write\n',
    );
    expect(ruleIds('release.yml', issues)).toContain('WRITE_PERMISSION');
  });
});

describe('release workflow rules (TD-013)', () => {
  it.each([
    ['branch trigger', "      - 'v*'\n", "      - 'v*'\n    branches: [main]\n", 'RELEASE_TRIGGER'],
    ['manual trigger', "      - 'v*'\n", "      - 'v*'\n  workflow_dispatch:\n", 'RELEASE_TRIGGER'],
    ['tag validation', '      - run: pnpm ci:release-tag\n', '', 'RELEASE_TAG_VALIDATION_MISSING'],
    [
      'CI gate',
      '    uses: ./.github/workflows/ci.yml\n',
      '    runs-on: ubuntu-latest\n',
      'RELEASE_GATE_MISSING',
    ],
    [
      'image push',
      '          docker push ghcr.io/vendor/taxdesk:1.0.0\n',
      '',
      'RELEASE_REGISTRY_MISSING',
    ],
    [
      'signing',
      '          cosign sign --yes ghcr.io/vendor/taxdesk@sha256:abc\n',
      '',
      'RELEASE_SIGNING_MISSING',
    ],
    [
      'GitHub Release',
      '          gh release create v1.0.0 bundle.tar.gz\n',
      '',
      'RELEASE_PUBLISH_MISSING',
    ],
    [
      'candidate promotion',
      '          docker buildx imagetools create --tag ghcr.io/vendor/taxdesk:1.0.0 ghcr.io/vendor/taxdesk@sha256:abc\n',
      '',
      'RELEASE_PROMOTION_MISSING',
    ],
  ])('rejects a release workflow without its %s', (_label, from, to, ruleId) => {
    expect(RELEASE).toContain(from);
    expect(ruleIds('release.yml', RELEASE.replace(from, to))).toContain(ruleId);
  });

  it('accepts a multi-platform buildx push and rejects buildx without --push', () => {
    const buildx = RELEASE.replace(
      '          docker push ghcr.io/vendor/taxdesk:1.0.0\n',
      '          docker buildx build \\\n            --platform linux/amd64,linux/arm64 \\\n            --tag ghcr.io/vendor/taxdesk:1.0.0 \\\n            --push \\\n            .\n',
    );
    expect(ruleIds('release.yml', buildx)).not.toContain('RELEASE_REGISTRY_MISSING');
    expect(ruleIds('release.yml', buildx.replace('--push \\\n', ''))).toContain(
      'RELEASE_REGISTRY_MISSING',
    );
  });

  it('rejects a signing key, a stored secret, and an action not pinned to a SHA', () => {
    const keyed = RELEASE.replace('cosign sign --yes', 'cosign sign --yes --key cosign.key');
    expect(ruleIds('release.yml', keyed)).toContain('RELEASE_SIGNING_KEY_FORBIDDEN');
    const secret = RELEASE.replace('${{ github.token }}', '${{ secrets.RELEASE_TOKEN }}');
    expect(ruleIds('release.yml', secret)).toContain('RELEASE_SECRET_FORBIDDEN');
    const tagged = RELEASE.replace(`actions/checkout@${'a'.repeat(40)}`, 'actions/checkout@v4');
    expect(ruleIds('release.yml', tagged)).toContain('RELEASE_ACTION_NOT_SHA_PINNED');
  });
});

describe('committed workflows', () => {
  it('satisfy the CI and release security policy', async () => {
    const result = await evaluateRepositoryWorkflows(REPOSITORY_ROOT);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.workflows).toEqual(['ci.yml', 'release.yml']);
  });

  it('run every required CI gate with no environment or secrets', async () => {
    const content = await readFile(join(WORKFLOW_DIRECTORY, 'ci.yml'), 'utf8');
    for (const command of [
      'pnpm install --frozen-lockfile',
      'pnpm typecheck',
      'pnpm lint',
      'pnpm test',
      'pnpm db:migrate:verify',
      'pnpm ci:secrets',
      'pnpm ci:workflows',
      'pnpm ci:config-posture',
      'pnpm build',
    ]) {
      expect(content).toContain(command);
    }
    expect(content).not.toContain('secrets.');
    expect(content).not.toContain('environment:');
    expect(content).toContain('workflow_call:');
  });

  it('publish a release only from a validated tag after the CI gate', async () => {
    const content = await readFile(join(WORKFLOW_DIRECTORY, 'release.yml'), 'utf8');
    expect(content).toContain('pnpm ci:release-tag');
    expect(content).toContain('uses: ./.github/workflows/ci.yml');
    expect(content).toContain('needs: [tag, gate]');
    expect(content).toContain('cosign sign --yes');
    expect(content).toContain('git tag --points-at HEAD');
    expect(content).toContain('docker buildx imagetools create');
    expect(content).toContain('--platform linux/amd64,linux/arm64');
    expect(content).toContain('release.yml@refs/tags/${CANDIDATE_TAG}');
    expect(content).toContain('taxdesk-${VERSION}-bundle.tar.gz');
    expect(content).not.toContain('secrets.');
  });

  it('reject the retired Cloudflare deployment and backup workflows', () => {
    const retired = workflow([
      'name: Deploy staging',
      'on:',
      '  push:',
      '    branches: [main]',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  deploy:',
      '    environment:',
      '      name: staging',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: pnpm db:migrate',
      '        env:',
      '          DATABASE_URL: ${{ secrets.STAGING_DATABASE_URL }}',
      '      - run: pnpm exec wrangler deploy --env staging',
      '        env:',
      '          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}',
    ]);
    expect(ruleIds('deploy-staging.yml', retired)).toEqual(
      expect.arrayContaining(['SERVER_SECRET_FORBIDDEN', 'SERVER_ACCESS_FORBIDDEN']),
    );
  });
});
