import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const templateDir = path.join(repoRoot, 'templates', 'wyrd-release');
const bootstrapScript = path.join(repoRoot, 'scripts', 'bootstrap-terraform-repo.sh');

const WORKER_RELEASE_MODEL = {
  $schema: 'https://intentional.foo/schemas/release-model/1',
  paths: {
    config: '.intentional/config.yml',
    intents: '.intentional/intents',
    model: '.intentional/release-model.json',
  },
  release_units: {
    'demo-service': {
      path: '.',
      changelog: 'CHANGELOG.md',
      disposition: 'managed',
      release_record: 'required',
      depends_on: [],
      ecosystems: ['npm'],
      projections: [],
      sources: [],
      tags: {},
    },
  },
  workspace_tags: {},
  release_groups: { fixed: [], linked: [] },
};

const WORKER_PLAN_JSON = {
  targets: {},
  deploy: { kind: 'cloudflare-worker', release_unit: 'demo-service' },
  environments: ['staging', 'production'],
  hooks: {},
  workflows: {},
};

const PAGES_PLAN_JSON = {
  targets: {},
  deploy: { kind: 'github-pages', release_unit: 'demo-docs' },
  environments: ['github-pages'],
  hooks: {},
  workflows: {},
};

function makeTempDir(prefix = 'wyrd-release-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name === '.git') continue;
    if (entry.isDirectory()) {
      out.push(...listFiles(full, base));
    } else {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function renderWyrdRelease({ parts, answers = {}, repoFiles = {}, releaseModel = null, planJson = null }) {
  const targetDir = makeTempDir();
  if (releaseModel) {
    writeJson(path.join(targetDir, '.intentional', 'release-model.json'), releaseModel);
  }
  if (planJson) {
    writeJson(path.join(targetDir, '.github', 'intentional', 'plan.json'), planJson);
  }
  for (const [rel, content] of Object.entries(repoFiles)) {
    const full = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const args = ['apply', templateDir, targetDir, '--answers', '-'];
  if (parts && parts.length > 0) {
    for (const part of parts) {
      args.push('--with', part);
    }
  }

  const payload = JSON.stringify({
    template: templateDir,
    answers,
  });

  const stdout = execFileSync('toha', args, {
    input: payload,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  return {
    dir: targetDir,
    stdout,
    files: listFiles(targetDir),
    read(rel) {
      return fs.readFileSync(path.join(targetDir, rel), 'utf8');
    },
    exists(rel) {
      return fs.existsSync(path.join(targetDir, rel));
    },
    cleanup() {
      fs.rmSync(targetDir, { recursive: true, force: true });
    },
  };
}

function runActionlint(dir) {
  const workflowsDir = path.join(dir, '.github', 'workflows');
  if (!fs.existsSync(workflowsDir)) return;
  const workflows = fs
    .readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .map((name) => path.join(workflowsDir, name));
  if (workflows.length === 0) return;

  try {
    execFileSync(
      'actionlint',
      ['-ignore', 'unexpected key "queue" for "concurrency" section', ...workflows],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (err) {
    const output = [err.stdout, err.stderr].filter(Boolean).join('\n');
    throw new Error(`actionlint failed for ${dir}:\n${output}`);
  }
}

test('part rendering: each part individually and all parts combined with zero overlap against release-chain', () => {
  const rendered = renderWyrdRelease({
    parts: ['terraform', 'homebrew', 'repo-wyrd-foo', 'docs-hooks'],
    releaseModel: WORKER_RELEASE_MODEL,
    planJson: WORKER_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      has_release_chain_infra_helpers: true,
      terraform_release_chain_gate: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-demo-service',
      homebrew_formula_name: 'demo-service',
      homebrew_description: 'Demo service CLI',
      homebrew_homepage: 'https://wyrd.foo/demo-service',
      homebrew_license: 'MIT',
      homebrew_source: 'github-release',
      homebrew_binary: 'demo-service',
      homebrew_archive_prefix: 'demo-service',
      homebrew_test_command: 'demo-service --version',
      docs_dedicated_site: true,
      docs_site_key: 'intentional.foo',
      docs_site_component: 'demo-service',
      docs_site_artifact_name: 'intentional-foo',
      docs_site_artifact_recipe: './.github/actions/build-site-artifact',
      docs_site_app_client_id_secret: 'INTENTIONAL_FOO_APP_CLIENT_ID',
      docs_site_app_private_key_secret: 'INTENTIONAL_FOO_APP_PRIVATE_KEY',
    },
  });

  try {
    runActionlint(rendered.dir);

    const expectedOwned = [
      '.github/actions/wyrd-homebrew-formula/action.yml',
      '.github/actions/wyrd-homebrew-formula/generate.py',
      '.github/actions/wyrd-submit-linux-packages/action.yml',
      '.github/workflows/publish-site.yml',
      '.github/workflows/publish-wyrd-foo.yml',
      '.github/workflows/terraform-apply-production.yml',
      '.github/workflows/terraform-apply-staging.yml',
      '.github/workflows/terraform-plan-exec.yml',
      '.github/workflows/terraform.yml',
      'infra/backend.tf',
    ];
    for (const file of expectedOwned) {
      assert.ok(rendered.exists(file), `expected ${file} to be rendered`);
    }
    assert.ok(!rendered.exists('.github/workflows/terraform-apply.yml'), 'github-environment mode must not render terraform-apply.yml');

    // Assert zero overlap with release-chain owned workflows and action tree.
    const releaseChainWorkflows = new Set([
      '.github/workflows/version.yml',
      '.github/workflows/release.yml',
      '.github/workflows/promote.yml',
      '.github/workflows/build.yml',
      '.github/workflows/smoke.yml',
      '.github/workflows/deploy-cloudflare-worker.yml',
      '.github/workflows/deploy-github-pages.yml',
      '.github/workflows/publish-github-release.yml',
      '.github/workflows/publish-npm.yml',
      '.github/workflows/publish-crates-io.yml',
      '.github/workflows/publish-homebrew.yml',
      '.github/workflows/publish-linux-packages.yml',
      '.github/workflows/announce.yml',
      '.github/workflows/abandon.yml',
    ]);
    for (const file of rendered.files) {
      assert.ok(!releaseChainWorkflows.has(file), `unexpected overlap with release-chain workflow: ${file}`);
      assert.ok(!file.startsWith('.github/actions/intentional-release/'), `unexpected overlap with intentional-release actions: ${file}`);
    }
  } finally {
    rendered.cleanup();
  }
});

test('standalone Terraform-first adoption without release-chain files succeeds for github-environment and service', () => {
  for (const approvalPath of ['github-environment', 'service']) {
    const rendered = renderWyrdRelease({
      parts: ['terraform'],
      answers: {
        default_branch: 'main',
        has_release_chain_plan: false,
        terraform_release_chain_gate: false,
        infra_path: 'infra',
        terraform_environments: 'staging production',
        terraform_version: '1.17.3',
        terraform_auto_apply_staging: true,
        terraform_use_github_environments: true,
        terraform_production_approval_path: approvalPath,
        ...(approvalPath === 'service' ? { terraform_allow_unreleased_service_approval: true } : {}),
        terraform_manage_backend: true,
        terraform_state_container_prefix: 'tfstate-standalone-app',
      },
    });

    try {
      runActionlint(rendered.dir);

      const tf = rendered.read('.github/workflows/terraform.yml');
      const planExec = rendered.read('.github/workflows/terraform-plan-exec.yml');
      const applyProd = rendered.read('.github/workflows/terraform-apply-production.yml');

      assert.doesNotMatch(tf, /begin-apply-/);
      assert.doesNotMatch(tf, /record-and-resume-/);
      assert.doesNotMatch(tf, /intentional-release\/infra/);
      assert.doesNotMatch(applyProd, /check-in-flight\.sh/);
      assert.doesNotMatch(planExec, /upload-artifact/);

      if (approvalPath === 'service') {
        assert.ok(rendered.exists('.github/workflows/terraform-apply.yml'));
        const tfApply = rendered.read('.github/workflows/terraform-apply.yml');
        assert.doesNotMatch(tfApply, /begin-apply-/);
        assert.doesNotMatch(tfApply, /record-and-resume-/);
        assert.match(tfApply, /verify-approval:/);
        assert.match(tfApply, /report-approval-outcome:/);
        assert.doesNotMatch(tf, /terraform-apply-production\.yml/);
        // First-step /claim role=apply must appear BEFORE azure/login in terraform-apply-production.yml
        const claimPos = applyProd.indexOf('/v1/terraform-approvals/claim');
        const azurePos = applyProd.indexOf('azure/login@');
        assert.ok(claimPos > 0 && azurePos > 0 && claimPos < azurePos, 'role=apply /claim must run before azure/login');
      } else {
        assert.ok(!rendered.exists('.github/workflows/terraform-apply.yml'));
      }
    } finally {
      rendered.cleanup();
    }
  }
});

test('gated Terraform Mode A github-environment (Worker + single-env github-pages) enforces contracts', () => {
  const rendered = renderWyrdRelease({
    parts: ['terraform'],
    planJson: PAGES_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      has_release_chain_infra_helpers: true,
      terraform_release_chain_gate: true,
      infra_path: 'infra',
      terraform_environments: 'github-pages',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-docs-site',
    },
  });

  try {
    runActionlint(rendered.dir);

    assert.ok(rendered.exists('.github/workflows/terraform-apply-github-pages.yml'));
    assert.ok(!rendered.exists('.github/workflows/terraform-apply-production.yml'));

    const tf = rendered.read('.github/workflows/terraform.yml');
    const planExec = rendered.read('.github/workflows/terraform-plan-exec.yml');
    const applyPages = rendered.read('.github/workflows/terraform-apply-github-pages.yml');

    // validate runs fmt/init/validate with contents: read alone
    assert.match(tf, /terraform -chdir="infra" fmt -check -recursive/);
    assert.match(tf, /terraform -chdir="infra" init -backend=false/);
    assert.match(tf, /terraform -chdir="infra" validate/);

    // github-pages treated as <prod_env> in verify-terraform-environments
    assert.match(tf, /verify-terraform-environments:/);
    assert.match(tf, /terraform-github-pages/);
    assert.match(tf, /can_admins_bypass/);
    assert.match(tf, /required_reviewers/);

    // action: plan skips begin-apply, apply, record-and-resume
    assert.match(tf, /begin-apply-github-pages:[\s\S]*?inputs\.action == 'apply'/);
    assert.match(tf, /record-and-resume-github-pages:[\s\S]*?inputs\.action == 'apply'/);
    assert.match(tf, /record-and-resume-github-pages:[\s\S]*?needs\.begin-apply-github-pages\.outputs\.lease-oid != ''/);
    assert.match(tf, /apply-run-attempt/);
    assert.match(tf, /lease-run-attempt/);
    assert.match(tf, /mode="applied"/);
    assert.match(tf, /mode="release-lease"/);
    assert.match(tf, /mode="mark-failed"/);
    assert.match(tf, /--mode="\$mode"/);
    assert.match(tf, /resume-stalled\.sh/);

    // plan-exec uses -lock=false, plan KV token, zero write perms, no tfplan artifact upload
    assert.match(planExec, /terraform -chdir="\$INFRA_PATH" plan -input=false -lock=false -detailed-exitcode/);
    assert.match(planExec, /cloudflare-terraform-plan-token/);
    assert.doesNotMatch(planExec, /cloudflare-terraform-apply-token/);
    assert.doesNotMatch(planExec, /contents:\s*write/);
    assert.doesNotMatch(planExec, /upload-artifact/);

    // apply-github-pages uses -lock=true, apply KV token, check-in-flight.sh, zero write perms
    assert.match(applyPages, /terraform -chdir="\$INFRA_PATH" plan -input=false -lock=true -detailed-exitcode/);
    assert.match(applyPages, /cloudflare-terraform-apply-token/);
    assert.match(applyPages, /check-in-flight\.sh/);
    assert.match(applyPages, /apply-run-attempt/);
    assert.match(applyPages, /apply-started/);
    assert.doesNotMatch(applyPages, /contents:\s*write/);
  } finally {
    rendered.cleanup();
  }
});

test('gated Terraform Mode A service and Mode B private GitHub Free enforce service approval & zero-environment isolation', () => {
  // Mode A + service
  const modeA = renderWyrdRelease({
    parts: ['terraform'],
    planJson: WORKER_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      has_release_chain_infra_helpers: true,
      terraform_release_chain_gate: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'service',
      terraform_allow_unreleased_service_approval: true,
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-private-team-app',
    },
  });

  try {
    runActionlint(modeA.dir);
    const tf = modeA.read('.github/workflows/terraform.yml');
    const tfApply = modeA.read('.github/workflows/terraform-apply.yml');
    const applyProd = modeA.read('.github/workflows/terraform-apply-production.yml');

    assert.match(tf, /retire-superseded-approval-production:/);
    assert.match(tf, /request-terraform-approval-production:/);
    assert.match(tf, /mode:\s*"zero-diff"/);
    assert.match(tf, /needs\.plan-production\.outputs\.plan-run-id/);
    assert.match(tf, /needs\.plan-production\.outputs\.plan-run-attempt/);
    assert.doesNotMatch(tf, /terraform-apply-production\.yml/);
    assert.match(tf, /terraform-apply-staging\.yml/);

    assert.match(tfApply, /verify-approval:/);
    assert.match(tfApply, /mode:\s*"stale-dispatch"/);
    assert.match(tfApply, /role:\s*"orchestrator"/);
    assert.match(tfApply, /begin-apply-production:/);
    assert.match(tfApply, /role:\s*"lease"/);
    assert.match(tfApply, /record-and-resume-production:/);
    assert.match(tfApply, /needs\.begin-apply-production\.outputs\.lease-oid != ''/);
    assert.match(tfApply, /report-approval-outcome:/);
    assert.match(tfApply, /\/v1\/terraform-approvals\/complete/);

    assert.match(applyProd, /role:\s*"apply"/);
    assert.match(applyProd, /environment:\s*terraform-production/);
  } finally {
    modeA.cleanup();
  }

  // Mode B (private GitHub Free, terraform_use_github_environments: false)
  const modeB = renderWyrdRelease({
    parts: ['terraform'],
    planJson: WORKER_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      has_release_chain_infra_helpers: true,
      terraform_release_chain_gate: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: false,
      terraform_allow_unreleased_service_approval: true,
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-private-free-app',
    },
  });

  try {
    runActionlint(modeB.dir);
    for (const rel of [
      '.github/workflows/terraform.yml',
      '.github/workflows/terraform-plan-exec.yml',
      '.github/workflows/terraform-apply-staging.yml',
      '.github/workflows/terraform-apply-production.yml',
      '.github/workflows/terraform-apply.yml',
    ]) {
      const content = modeB.read(rel);
      assert.doesNotMatch(content, /^\s+environment:\s+terraform-/m, `${rel} must not declare a GitHub environment in Mode B`);
    }

    const tf = modeB.read('.github/workflows/terraform.yml');
    const planExec = modeB.read('.github/workflows/terraform-plan-exec.yml');
    const applyStaging = modeB.read('.github/workflows/terraform-apply-staging.yml');
    const applyProd = modeB.read('.github/workflows/terraform-apply-production.yml');

    assert.doesNotMatch(tf, /verify-terraform-environments:/);
    assert.match(planExec, /vars\.TERRAFORM_PLAN_AZURE_CLIENT_ID/);
    assert.match(planExec, /vars\.TERRAFORM_PLAN_KEY_VAULT_URL/);
    assert.match(applyStaging, /vars\.TERRAFORM_STAGING_AZURE_CLIENT_ID/);
    assert.match(applyStaging, /vars\.TERRAFORM_STAGING_KEY_VAULT_URL/);
    assert.match(applyProd, /vars\.TERRAFORM_PRODUCTION_AZURE_CLIENT_ID/);
    assert.match(applyProd, /vars\.TERRAFORM_PRODUCTION_KEY_VAULT_URL/);
    assert.match(modeB.stdout, /PREVIEW ONLY \(blocked by wyrd-company\/intentional-release#250\)/);
  } finally {
    modeB.cleanup();
  }
});

test('Review Round 1 guards: reserved plan env, service gate (#250), staging auto-apply=false zero-diff, after-apply container prefix, and same-tree/untagged-landed wakeup', () => {
  // 1) 'plan' environment name is rejected in interview (Toha protocol status: "ended", kind: "stop", 0 files)
  const badPlan = renderWyrdRelease({
    parts: ['terraform'],
    answers: {
      default_branch: 'main',
      has_release_chain_plan: false,
      terraform_release_chain_gate: false,
      infra_path: 'infra',
      terraform_environments: 'plan production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-bad-plan',
    },
  });
  try {
    const resp = JSON.parse(badPlan.stdout);
    assert.equal(resp.status, 'ended');
    assert.equal(resp.kind, 'stop');
    assert.match(resp.label, /reserved/);
    assert.equal(badPlan.files.length, 0);
  } finally {
    badPlan.cleanup();
  }

  // 2) service approval and Mode B are gated by default until intentional-release#250 ships
  for (const answers of [
    {
      default_branch: 'main',
      has_release_chain_plan: false,
      terraform_release_chain_gate: false,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'service',
      terraform_allow_unreleased_service_approval: false,
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-gated',
    },
    {
      default_branch: 'main',
      has_release_chain_plan: false,
      terraform_release_chain_gate: false,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: false,
      terraform_allow_unreleased_service_approval: false,
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-gated-free',
    },
  ]) {
    const gated = renderWyrdRelease({ parts: ['terraform'], answers });
    try {
      const resp = JSON.parse(gated.stdout);
      assert.equal(resp.status, 'ended');
      assert.equal(resp.kind, 'stop');
      assert.match(resp.label, /intentional-release#250/);
      assert.equal(gated.files.length, 0);
    } finally {
      gated.cleanup();
    }
  }

  // 3) terraform_auto_apply_staging: false with gate enabled skips push and automated wakeup applies,
  // requires explicit apply_manual_staging=true for manual staging apply, omits staging recorder wakeup,
  // and still records zero-diff on push and wakes production normally
  const noAutoStaging = renderWyrdRelease({
    parts: ['terraform'],
    planJson: WORKER_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      has_release_chain_infra_helpers: true,
      terraform_release_chain_gate: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: false,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-manual-staging',
    },
  });
  try {
    runActionlint(noAutoStaging.dir);
    const tf = noAutoStaging.read('.github/workflows/terraform.yml');
    const planExec = noAutoStaging.read('.github/workflows/terraform-plan-exec.yml');
    assert.match(
      tf,
      /apply_manual_staging:\n[\s\S]*?required:\s*false\n\s+type:\s*boolean\n\s+default:\s*false/,
    );
    assert.match(
      tf,
      /begin-apply-staging:\n[\s\S]*?if: >-\n\s+\(github\.event_name == 'workflow_dispatch' && inputs\.action == 'apply' && inputs\.apply_manual_staging == true\) &&/,
    );
    assert.match(
      tf,
      /apply-staging:\n[\s\S]*?if: >-\n\s+\(github\.event_name == 'workflow_dispatch' && inputs\.action == 'apply' && inputs\.apply_manual_staging == true\) &&/,
    );
    // Staging recorder records zero-diff, resumes stalled releases, and dispatches a safe
    // apply_manual_staging=false wakeup so overlapping zero-diff pushes can re-plan & record
    // without ever authorizing an automated staging apply
    const stagingRecIdx = tf.indexOf('  record-and-resume-staging:');
    const prodPlanIdx = tf.indexOf('  plan-production:');
    assert.ok(stagingRecIdx > 0 && prodPlanIdx > stagingRecIdx);
    const stagingRecBlock = tf.slice(stagingRecIdx, prodPlanIdx);
    assert.match(stagingRecBlock, /--mode=zero-diff --expected-infra-oid="\$EXPECTED_INFRA_OID"/);
    assert.match(stagingRecBlock, /resume-stalled\.sh "\$ENVIRONMENT"/);
    assert.match(
      stagingRecBlock,
      /workflows\/terraform\.yml\/dispatches" \\\n\s+-f ref="\$DEFAULT_BRANCH" -f "inputs\[environment\]=\$\{ENVIRONMENT\}" -f "inputs\[action\]=apply" -f "inputs\[apply_manual_staging\]=false"/,
    );
    // Production keeps its standard trigger and recorder wakeup (scoped to production, without apply_manual_staging)
    assert.match(
      tf,
      /begin-apply-production:\n[\s\S]*?if: >-\n\s+\(github\.event_name == 'push' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.action == 'apply'\)\) &&/,
    );
    const prodRecBlock = tf.slice(tf.indexOf('  record-and-resume-production:'));
    assert.match(prodRecBlock, /workflows\/terraform\.yml\/dispatches/);
    assert.doesNotMatch(prodRecBlock, /apply_manual_staging/);
    // 4) after-apply command passes --state-container-prefix matching rendered CONTAINER_PREFIX and documents manual staging
    const afterApply = JSON.parse(noAutoStaging.stdout).messages.join('\n');
    assert.match(afterApply, /--state-container-prefix "tfstate-manual-staging"/);
    assert.match(afterApply, /apply_manual_staging=true/);
    assert.match(planExec, /CONTAINER_PREFIX:\s*"tfstate-manual-staging"/);
    // 5) wakeup uses infra_detect_release without --depth=1 truncation and compares release tree against default_tree
    assert.match(tf, /source \.github\/actions\/intentional-release\/infra\/common\.sh/);
    assert.match(tf, /infra_detect_release "\$DEFAULT_BRANCH"/);
    assert.match(tf, /if \[\[ "\$rel_tree" != "\$default_tree" \]\]; then/);
    assert.doesNotMatch(tf, /--depth=1/);
  } finally {
    noAutoStaging.cleanup();
  }

  // 6) Paired render with deployable Worker plan.json but release-chain infra_gate=false (no infra helpers):
  // default terraform_release_chain_gate is false (no missing helper calls), and forcing true stops cleanly
  const workerNoHelpersDefault = renderWyrdRelease({
    parts: ['terraform'],
    planJson: WORKER_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-worker-no-gate',
    },
  });
  try {
    runActionlint(workerNoHelpersDefault.dir);
    const tf = workerNoHelpersDefault.read('.github/workflows/terraform.yml');
    const applyStaging = workerNoHelpersDefault.read('.github/workflows/terraform-apply-staging.yml');
    assert.doesNotMatch(tf, /begin-apply-/);
    assert.doesNotMatch(tf, /record-and-resume-/);
    assert.doesNotMatch(tf, /intentional-release\/infra/);
    assert.doesNotMatch(applyStaging, /check-in-flight\.sh/);
    assert.doesNotMatch(tf, /apply_manual_staging/);
  } finally {
    workerNoHelpersDefault.cleanup();
  }

  for (const extraAnswers of [{}, { has_release_chain_infra_helpers: false }]) {
    const workerNoHelpersForcedGate = renderWyrdRelease({
      parts: ['terraform'],
      planJson: WORKER_PLAN_JSON,
      answers: {
        default_branch: 'main',
        has_release_chain_plan: true,
        ...extraAnswers,
        terraform_release_chain_gate: true,
        infra_path: 'infra',
        terraform_environments: 'staging production',
        terraform_version: '1.17.3',
        terraform_auto_apply_staging: true,
        terraform_use_github_environments: true,
        terraform_production_approval_path: 'github-environment',
        terraform_manage_backend: true,
        terraform_state_container_prefix: 'tfstate-worker-no-gate',
      },
    });
    try {
      const resp = JSON.parse(workerNoHelpersForcedGate.stdout);
      assert.equal(resp.status, 'ended');
      assert.equal(resp.kind, 'stop');
      assert.match(resp.label, /deployable release-chain plan.*infra_gate/);
      assert.deepEqual(workerNoHelpersForcedGate.files, ['.github/intentional/plan.json']);
    } finally {
      workerNoHelpersForcedGate.cleanup();
    }
  }

  // Paired render with deployable Worker plan.json AND has_release_chain_infra_helpers: true defaults gate to true
  // and validates helper presence in the validate job
  const workerWithHelpersDefault = renderWyrdRelease({
    parts: ['terraform'],
    planJson: WORKER_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      has_release_chain_infra_helpers: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-worker-gated',
    },
  });
  try {
    runActionlint(workerWithHelpersDefault.dir);
    const tf = workerWithHelpersDefault.read('.github/workflows/terraform.yml');
    assert.match(tf, /Verify release-chain infrastructure gate helpers/);
    assert.match(tf, /begin-apply-staging:/);
    assert.match(tf, /record-and-resume-staging:/);
  } finally {
    workerWithHelpersDefault.cleanup();
  }

  // 7) Publish-only plan (no deploy target): default terraform_release_chain_gate is false, and forcing true stops cleanly
  const publishOnlyPlan = { targets: {}, hooks: {}, workflows: {} };
  const publishOnlyDefault = renderWyrdRelease({
    parts: ['terraform', 'docs-hooks'],
    releaseModel: WORKER_RELEASE_MODEL,
    planJson: publishOnlyPlan,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-pub-only',
      docs_dedicated_site: false,
    },
  });
  try {
    runActionlint(publishOnlyDefault.dir);
    const tf = publishOnlyDefault.read('.github/workflows/terraform.yml');
    assert.doesNotMatch(tf, /begin-apply-/);
    assert.doesNotMatch(tf, /record-and-resume-/);
    assert.doesNotMatch(tf, /intentional-release\/infra/);
  } finally {
    publishOnlyDefault.cleanup();
  }

  const publishOnlyForcedGate = renderWyrdRelease({
    parts: ['terraform', 'docs-hooks'],
    releaseModel: WORKER_RELEASE_MODEL,
    planJson: publishOnlyPlan,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      terraform_release_chain_gate: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-pub-only',
      docs_dedicated_site: false,
    },
  });
  try {
    const resp = JSON.parse(publishOnlyForcedGate.stdout);
    assert.equal(resp.status, 'ended');
    assert.equal(resp.kind, 'stop');
    assert.match(resp.label, /deployable release-chain plan.*infra_gate/);
    assert.deepEqual(publishOnlyForcedGate.files, ['.github/intentional/plan.json', '.intentional/release-model.json']);
  } finally {
    publishOnlyForcedGate.cleanup();
  }
});

test('recorder wakeup preserves full first-parent history to detect landed untagged releases and wakes same-tree active releases', () => {
  // Render terraform.yml with gate enabled and verify the wakeup block against a real local Git repo
  const rendered = renderWyrdRelease({
    parts: ['terraform'],
    planJson: WORKER_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      has_release_chain_infra_helpers: true,
      terraform_release_chain_gate: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: true,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-wakeup-git',
    },
  });
  const tmp = makeTempDir('wakeup-git-');
  try {
    const tf = rendered.read('.github/workflows/terraform.yml');
    // Extract the exact wakeup snippet between `source .github/actions/intentional-release/infra/common.sh` and its closing `fi`
    const startIdx = tf.indexOf('source .github/actions/intentional-release/infra/common.sh');
    assert.ok(startIdx > 0, 'wakeup sources common.sh');
    const tail = tf.slice(startIdx);
    const endMarker = 'if [[ "$OUTCOME" == "drift-aborted" ]]; then';
    const endIdx = tail.indexOf(endMarker);
    assert.ok(endIdx > 0);
    const wakeupBlock = tail
      .slice(0, endIdx)
      .split('\n')
      .map((l) => l.replace(/^ {12}/, ''))
      .join('\n')
      .replace(/^\s*fi\s*$/m, (m) => m);
    // Drop the outer `if grep -qx 'lease-cleared=true'` closing `fi` at the end
    const wakeupLines = wakeupBlock.trimEnd().split('\n');
    assert.equal(wakeupLines.at(-1).trim(), 'fi');
    const innerWakeup = wakeupLines.slice(0, -1).join('\n');

    const bare = path.join(tmp, 'origin.git');
    const work = path.join(tmp, 'work');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    const git = (cwd, args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { env: gitEnv });
    execFileSync('git', ['clone', '--quiet', bare, work], { env: gitEnv });

    // Install minimal self-contained infra/common.sh implementing the exact infra_detect_release contract
    const infraHelperDir = path.join(work, '.github', 'actions', 'intentional-release', 'infra');
    fs.mkdirSync(infraHelperDir, { recursive: true });
    fs.writeFileSync(
      path.join(infraHelperDir, 'common.sh'),
      `#!/usr/bin/env bash
infra_git_remote() { git "$@"; }
remote_oid() { local fn="$1" ref="$2"; "$fn" ls-remote origin "$ref" | awk 'NR==1 { print $1 }'; }
infra_ref_field() { git show --no-patch --format=%B "$1" | awk -v k="$2" 'index($0, k ": ") == 1 { print substr($0, length(k) + 3); exit }'; }
infra_tree_at_commit() { git rev-parse --quiet --verify "$1:$2"; }
infra_detect_release() {
  local default_branch="$1" mark_oid
  mark_oid="$(remote_oid infra_git_remote refs/heads/intentional-release/in-flight)"
  if [[ -n "$mark_oid" ]]; then printf '%s in-flight\\n' "$mark_oid"; return 0; fi
  infra_git_remote fetch --quiet --no-tags origin "refs/heads/$default_branch" >/dev/null
  local tip candidate=""
  tip="$(git rev-parse --quiet --verify FETCH_HEAD)"
  while IFS= read -r commit; do
    if git rev-parse --quiet --verify "\${commit}^1" >/dev/null 2>&1 && ! git diff --quiet "\${commit}^1" "$commit" -- CHANGELOG.md; then
      candidate="$commit"; break
    fi
  done < <(git log --first-parent --diff-filter=D --format=%H --max-count=50 "$tip" -- .intentional/intents)
  if [[ -n "$candidate" ]]; then printf '%s landed-untagged\\n' "$candidate"; fi
}
`,
      { mode: 0o755 },
    );

    // Commit 0: initial intent + infra v1 + changelog
    writeJson(path.join(work, '.intentional', 'release-model.json'), WORKER_RELEASE_MODEL);
    fs.mkdirSync(path.join(work, '.intentional', 'intents'), { recursive: true });
    fs.writeFileSync(path.join(work, '.intentional', 'intents', 'a.md'), 'intent a\n');
    fs.writeFileSync(path.join(work, 'CHANGELOG.md'), '# Changelog\n');
    fs.mkdirSync(path.join(work, 'infra'), { recursive: true });
    fs.writeFileSync(path.join(work, 'infra', 'main.tf'), 'resource "null_resource" "v1" {}\n');
    git(work, ['add', '-A']);
    git(work, ['commit', '-qm', 'initial']);
    git(work, ['push', '-u', 'origin', 'main']);

    // Commit C1: landed untagged release (deletes intent, updates CHANGELOG.md, keeps infra v1)
    fs.rmSync(path.join(work, '.intentional', 'intents', 'a.md'));
    fs.writeFileSync(path.join(work, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.0\n');
    git(work, ['add', '-A']);
    git(work, ['commit', '-qm', 'release 1.0.0']);
    const c1 = git(work, ['rev-parse', 'HEAD']);
    const c1Tree = git(work, ['rev-parse', `${c1}:infra`]);

    // Commit C2: newer infra push on top of untagged release C1 (changes infra to v2)
    fs.writeFileSync(path.join(work, 'infra', 'main.tf'), 'resource "null_resource" "v2" {}\n');
    git(work, ['add', '-A']);
    git(work, ['commit', '-qm', 'infra v2']);
    const c2 = git(work, ['rev-parse', 'HEAD']);
    git(work, ['push', 'origin', 'main']);

    const dispatchLog = path.join(tmp, 'dispatch.log');
    fs.writeFileSync(
      path.join(binDir, 'gh'),
      `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(dispatchLog)}\n`,
      { mode: 0o755 },
    );

    // Case 1: C1 is landed-untagged behind C2 with a DIFFERENT infra tree -> must NOT dispatch
    fs.writeFileSync(dispatchLog, '');
    execFileSync('bash', ['-euo', 'pipefail', '-c', innerWakeup], {
      cwd: work,
      env: {
        ...gitEnv,
        PATH: `${binDir}:${process.env.PATH}`,
        ENVIRONMENT: 'staging',
        DEFAULT_BRANCH: 'main',
        INFRA_PATH: 'infra',
        INFRA_TREE: c1Tree,
        REPOSITORY: 'wyrd-company/demo',
        mode: 'applied',
      },
    });
    assert.equal(fs.readFileSync(dispatchLog, 'utf8').trim(), '', 'conflicting landed-untagged C1 behind C2 must suppress dispatch');

    // Case 2: Active in-flight release carrying SAME tree (C2) -> MUST dispatch terraform.yml
    git(work, ['push', 'origin', `${c2}:refs/heads/intentional-release/in-flight`]);
    fs.writeFileSync(dispatchLog, '');
    execFileSync('bash', ['-euo', 'pipefail', '-c', innerWakeup], {
      cwd: work,
      env: {
        ...gitEnv,
        PATH: `${binDir}:${process.env.PATH}`,
        ENVIRONMENT: 'staging',
        DEFAULT_BRANCH: 'main',
        INFRA_PATH: 'infra',
        INFRA_TREE: c1Tree,
        REPOSITORY: 'wyrd-company/demo',
        mode: 'applied',
      },
    });
    assert.match(fs.readFileSync(dispatchLog, 'utf8'), /workflows\/terraform\.yml\/dispatches/);
  } finally {
    rendered.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('manual-only staging preserves zero-diff overlap recovery without allowing automated staging applies', () => {
  const rendered = renderWyrdRelease({
    parts: ['terraform'],
    planJson: WORKER_PLAN_JSON,
    answers: {
      default_branch: 'main',
      has_release_chain_plan: true,
      has_release_chain_infra_helpers: true,
      terraform_release_chain_gate: true,
      infra_path: 'infra',
      terraform_environments: 'staging production',
      terraform_version: '1.17.3',
      terraform_auto_apply_staging: false,
      terraform_use_github_environments: true,
      terraform_production_approval_path: 'github-environment',
      terraform_manage_backend: true,
      terraform_state_container_prefix: 'tfstate-overlap-staging',
    },
  });
  const tmp = makeTempDir('staging-overlap-');
  try {
    runActionlint(rendered.dir);
    const tf = rendered.read('.github/workflows/terraform.yml');
    const stagingRecIdx = tf.indexOf('  record-and-resume-staging:');
    const prodPlanIdx = tf.indexOf('  plan-production:');
    assert.ok(stagingRecIdx > 0 && prodPlanIdx > stagingRecIdx);
    const stagingRecJob = tf.slice(stagingRecIdx, prodPlanIdx);
    const runMarker = '        run: |\n';
    const runStart = stagingRecJob.indexOf(runMarker);
    assert.ok(runStart > 0);
    const recorderScript = stagingRecJob
      .slice(runStart + runMarker.length)
      .split('\n')
      .map((l) => l.replace(/^ {10}/, ''))
      .join('\n');

    const bare = path.join(tmp, 'origin.git');
    const work = path.join(tmp, 'work');
    const binDir = path.join(tmp, 'bin');
    const runnerTemp = path.join(tmp, 'runner-temp');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runnerTemp, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    const git = (cwd, args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { env: gitEnv });
    execFileSync('git', ['clone', '--quiet', bare, work], { env: gitEnv });

    // Install minimal self-contained infra helpers modeling CAS expected-infra-oid, lease clearing, and gate check
    const infraHelperDir = path.join(work, '.github', 'actions', 'intentional-release', 'infra');
    fs.mkdirSync(infraHelperDir, { recursive: true });
    fs.writeFileSync(
      path.join(infraHelperDir, 'common.sh'),
      `#!/usr/bin/env bash
infra_git_remote() { git "$@"; }
remote_oid() { local fn="$1" ref="$2"; "$fn" ls-remote origin "$ref" | awk 'NR==1 { print $1 }'; }
infra_ref_field() { git show --no-patch --format=%B "$1" | awk -v k="$2" 'index($0, k ": ") == 1 { print substr($0, length(k) + 3); exit }'; }
infra_tree_at_commit() { git rev-parse --quiet --verify "$1:$2"; }
infra_detect_release() { :; }
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(infraHelperDir, 'record-applied.sh'),
      `#!/usr/bin/env bash
set -euo pipefail
env_name="$1"; infra_path="$2"; commit="$3"; shift 3
mode=""; expected_oid=""; lease_oid=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode=*) mode="\${1#*=}"; shift ;;
    --expected-infra-oid=*) expected_oid="\${1#*=}"; shift ;;
    --lease-oid) lease_oid="$2"; shift 2 ;;
    --lease-oid=*) lease_oid="\${1#*=}"; shift ;;
    *) shift ;;
  esac
done
tree="$(git rev-parse "\${commit}:\${infra_path}")"
marker_ref="refs/intentional-release/infra/\${env_name}"
lease_ref="refs/intentional-release/infra-applying/\${env_name}"
live_marker="$(git ls-remote origin "$marker_ref" | awk 'NR==1 { print $1 }')"
if [[ "$mode" == "zero-diff" ]]; then
  if [[ "$live_marker" != "$expected_oid" ]]; then
    echo "Refusing stale zero-diff recording: expected=\${expected_oid} live=\${live_marker}" >&2
    exit 1
  fi
  empty_tree="$(git hash-object -t tree /dev/null)"
  new_oid="$(printf 'commit: %s\\ntree: %s\\n' "$commit" "$tree" | git commit-tree "$empty_tree")"
  git push --quiet --force-with-lease="\${marker_ref}:\${live_marker}" origin "\${new_oid}:\${marker_ref}"
  exit 0
fi
if [[ "$mode" == "applied" ]]; then
  live_lease="$(git ls-remote origin "$lease_ref" | awk 'NR==1 { print $1 }')"
  [[ "$live_lease" == "$lease_oid" ]] || { echo "Lease mismatch" >&2; exit 1; }
  empty_tree="$(git hash-object -t tree /dev/null)"
  new_oid="$(printf 'commit: %s\\ntree: %s\\n' "$commit" "$tree" | git commit-tree "$empty_tree")"
  git push --quiet --atomic --force-with-lease="\${marker_ref}:\${live_marker}" --force-with-lease="\${lease_ref}:\${lease_oid}" origin "\${new_oid}:\${marker_ref}" ":\${lease_ref}"
  echo "lease-cleared=true" >>"\${GITHUB_OUTPUT:?}"
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(infraHelperDir, 'resume-stalled.sh'),
      `#!/usr/bin/env bash\necho "resume:$1" >> "\${RESUME_LOG:?}"\n`,
      { mode: 0o755 },
    );

    // Commit 0: baseline infra v0, already recorded in refs/intentional-release/infra/staging
    fs.mkdirSync(path.join(work, 'infra'), { recursive: true });
    fs.writeFileSync(path.join(work, 'infra', 'main.tf'), 'resource "null_resource" "v0" {}\n');
    git(work, ['add', '-A']);
    git(work, ['commit', '-qm', 'infra v0']);
    const c0 = git(work, ['rev-parse', 'HEAD']);
    const c0Tree = git(work, ['rev-parse', `${c0}:infra`]);
    const emptyTree = git(work, ['hash-object', '-t', 'tree', '/dev/null']);
    const oldMarkerOid = execFileSync('git', ['commit-tree', emptyTree], {
      cwd: work,
      env: gitEnv,
      input: `commit: ${c0}\ntree: ${c0Tree}\n`,
      encoding: 'utf8',
    }).trim();
    git(work, ['push', '-u', 'origin', 'main']);
    git(work, ['push', 'origin', `${oldMarkerOid}:refs/intentional-release/infra/staging`]);

    // Commit A: attended staging infra change with an active apply lease
    fs.writeFileSync(path.join(work, 'infra', 'main.tf'), 'resource "null_resource" "v1" {}\n');
    git(work, ['add', 'infra/main.tf']);
    git(work, ['commit', '-qm', 'infra v1 (attended A)']);
    const commitA = git(work, ['rev-parse', 'HEAD']);
    const treeA = git(work, ['rev-parse', `${commitA}:infra`]);
    const leaseOidA = execFileSync('git', ['commit-tree', emptyTree], {
      cwd: work,
      env: gitEnv,
      input: `commit: ${commitA}\ntree: ${treeA}\nstate: applying\n`,
      encoding: 'utf8',
    }).trim();
    git(work, ['push', 'origin', `${leaseOidA}:refs/intentional-release/infra-applying/staging`]);

    // Commit B: comment-only Terraform change pushed while attended apply A is running
    fs.writeFileSync(path.join(work, 'infra', 'main.tf'), '# comment-only change B\nresource "null_resource" "v1" {}\n');
    git(work, ['add', 'infra/main.tf']);
    git(work, ['commit', '-qm', 'comment-only B']);
    const commitB = git(work, ['rev-parse', 'HEAD']);
    const treeB = git(work, ['rev-parse', `${commitB}:infra`]);
    git(work, ['push', 'origin', 'main']);

    const dispatchLog = path.join(tmp, 'dispatch.log');
    const resumeLog = path.join(tmp, 'resume.log');
    fs.writeFileSync(dispatchLog, '');
    fs.writeFileSync(resumeLog, '');
    fs.writeFileSync(
      path.join(binDir, 'gh'),
      `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(dispatchLog)}\n`,
      { mode: 0o755 },
    );

    const baseEnv = {
      ...gitEnv,
      PATH: `${binDir}:${process.env.PATH}`,
      RUNNER_TEMP: runnerTemp,
      RESUME_LOG: resumeLog,
      GH_TOKEN: 'dummy',
      DEFAULT_BRANCH: 'main',
      ENVIRONMENT: 'staging',
      INFRA_PATH: 'infra',
      REPOSITORY: 'wyrd-company/demo',
      SERVER_URL: 'https://github.com',
      RUN_ID: '100',
      RUN_ATTEMPT: '1',
    };

    // 1) Attended apply A's recorder runs: advances staging marker to A, clears lease,
    // and dispatches a safe apply_manual_staging=false wakeup for newer tree B
    execFileSync('bash', ['-euo', 'pipefail', '-c', recorderScript], {
      cwd: work,
      env: {
        ...baseEnv,
        COMMIT: commitA,
        INFRA_TREE: treeA,
        PLAN_EXIT_CODE: '2',
        EXPECTED_INFRA_OID: oldMarkerOid,
        LEASE_OID: leaseOidA,
        LEASE_RUN_ATTEMPT: '1',
        APPLY_RESULT: 'success',
        APPLY_RUN_ATTEMPT: '1',
        APPLY_STARTED: 'true',
        APPLIED: 'true',
        OUTCOME: 'applied',
      },
    });
    const markerAfterA = git(work, ['ls-remote', 'origin', 'refs/intentional-release/infra/staging']).split(/\s+/)[0];
    assert.notEqual(markerAfterA, oldMarkerOid, 'A must advance the staging marker');
    const dispatches = fs.readFileSync(dispatchLog, 'utf8').trim();
    assert.match(dispatches, /workflows\/terraform\.yml\/dispatches/);
    assert.match(dispatches, /inputs\[environment\]=staging/);
    assert.match(dispatches, /inputs\[action\]=apply/);
    assert.match(dispatches, /inputs\[apply_manual_staging\]=false/);
    assert.doesNotMatch(dispatches, /apply_manual_staging\]=true/);

    // 2) Overlapping push B's original recorder captured stale oldMarkerOid -> fails closed with exit 1
    assert.throws(
      () =>
        execFileSync('bash', ['-euo', 'pipefail', '-c', recorderScript], {
          cwd: work,
          env: {
            ...baseEnv,
            COMMIT: commitB,
            INFRA_TREE: treeB,
            PLAN_EXIT_CODE: '0',
            EXPECTED_INFRA_OID: oldMarkerOid,
            LEASE_OID: '',
            LEASE_RUN_ATTEMPT: '',
            APPLY_RESULT: 'skipped',
            APPLY_RUN_ATTEMPT: '',
            APPLY_STARTED: '',
            APPLIED: '',
            OUTCOME: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      /Refusing stale zero-diff recording/,
    );

    // 3) Woken run (apply_manual_staging=false) re-plans B with zero diff & fresh markerAfterA ->
    // records B's tree on refs/intentional-release/infra/staging and resumes stalled release
    execFileSync('bash', ['-euo', 'pipefail', '-c', recorderScript], {
      cwd: work,
      env: {
        ...baseEnv,
        COMMIT: commitB,
        INFRA_TREE: treeB,
        PLAN_EXIT_CODE: '0',
        EXPECTED_INFRA_OID: markerAfterA,
        LEASE_OID: '',
        LEASE_RUN_ATTEMPT: '',
        APPLY_RESULT: 'skipped',
        APPLY_RUN_ATTEMPT: '',
        APPLY_STARTED: '',
        APPLIED: '',
        OUTCOME: '',
      },
    });
    git(work, ['fetch', '--quiet', 'origin', 'refs/intentional-release/infra/staging']);
    const recordedBody = git(work, ['show', '--no-patch', '--format=%B', 'FETCH_HEAD']);
    assert.match(recordedBody, new RegExp(`tree: ${treeB}`));
    assert.match(fs.readFileSync(resumeLog, 'utf8'), /resume:staging\nresume:staging/);
  } finally {
    rendered.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('docs-hooks conform to release-chain hook-triggers contract and forward dry-run cleanly', () => {
  const rendered = renderWyrdRelease({
    parts: ['docs-hooks'],
    releaseModel: WORKER_RELEASE_MODEL,
    answers: {
      docs_dedicated_site: true,
      docs_site_key: 'intentional.foo',
      docs_site_component: 'intentional',
      docs_site_artifact_name: 'intentional-foo',
      docs_site_artifact_recipe: './.github/actions/build-site-artifact',
      docs_site_app_client_id_secret: 'INTENTIONAL_FOO_APP_CLIENT_ID',
      docs_site_app_private_key_secret: 'INTENTIONAL_FOO_APP_PRIVATE_KEY',
    },
  });

  try {
    runActionlint(rendered.dir);

    const wyrdFoo = rendered.read('.github/workflows/publish-wyrd-foo.yml');
    const site = rendered.read('.github/workflows/publish-site.yml');

    for (const [name, content] of [
      ['publish-wyrd-foo.yml', wyrdFoo],
      ['publish-site.yml', site],
    ]) {
      assert.match(content, /workflow_call:/, `${name} must declare workflow_call`);
      assert.doesNotMatch(content, /^\s+push:/m, `${name} must not trigger on push`);
      assert.doesNotMatch(content, /^\s+create:/m, `${name} must not trigger on create`);
      assert.doesNotMatch(content, /^\s+release:/m, `${name} must not trigger on release`);
    }

    assert.match(wyrdFoo, /dry-run:\s*\$\{\{\s*inputs\.dry-run\s*\}\}/);
    assert.match(wyrdFoo, /wyrd-company\/wyrd\.foo\/\.github\/workflows\/publish-docs\.yml@[0-9a-f]{40}/);

    assert.match(site, /component:\s*"?intentional"?/);
    assert.match(site, /version:\s*\$\{\{\s*needs\.artifact\.outputs\.version\s*\}\}/);
    assert.match(site, /artifact:\s*"?intentional-foo"?/);
    assert.match(site, /date:\s*\$\{\{\s*needs\.artifact\.outputs\.date\s*\}\}/);
    assert.match(site, /dry-run:\s*\$\{\{\s*inputs\.dry-run\s*\}\}/);
    assert.match(site, /app-client-id:\s*\$\{\{\s*secrets\.INTENTIONAL_FOO_APP_CLIENT_ID\s*\}\}/);
    assert.match(site, /app-private-key:\s*\$\{\{\s*secrets\.INTENTIONAL_FOO_APP_PRIVATE_KEY\s*\}\}/);
  } finally {
    rendered.cleanup();
  }
});

test('repo-wyrd-foo and homebrew composite actions match release-chain contracts and generate.py renders valid Ruby formulae', () => {
  // 1) repo-wyrd-foo + homebrew (github-release)
  const ghRendered = renderWyrdRelease({
    parts: ['repo-wyrd-foo', 'homebrew'],
    releaseModel: WORKER_RELEASE_MODEL,
    answers: {
      homebrew_formula_name: 'demo-cli',
      homebrew_description: 'Demo CLI tool',
      homebrew_homepage: 'https://wyrd.foo/demo-cli',
      homebrew_license: 'MIT',
      homebrew_source: 'github-release',
      homebrew_binary: 'demo',
      homebrew_archive_prefix: 'demo-cli',
      homebrew_test_command: 'demo --version',
    },
  });

  try {
    const linuxAction = ghRendered.read('.github/actions/wyrd-submit-linux-packages/action.yml');
    for (const input of ['version', 'release', 'files-directory', 'consumer-path', 'dry-run']) {
      assert.match(linuxAction, new RegExp(`^\\s+${input}:`, 'm'));
    }
    assert.match(linuxAction, /wyrd-company\/repo\.wyrd\.foo\/\.github\/actions\/submit-linux-packages@[0-9a-f]{40}/);

    const brewAction = ghRendered.read('.github/actions/wyrd-homebrew-formula/action.yml');
    for (const input of ['release', 'version', 'files-directory', 'output']) {
      assert.match(brewAction, new RegExp(`^\\s+${input}:`, 'm'));
    }

    // Run generate.py against a fixture SHA256SUMS
    const filesDir = makeTempDir('brew-gh-');
    try {
      const sha1 = '1'.repeat(64);
      const sha2 = '2'.repeat(64);
      fs.writeFileSync(
        path.join(filesDir, 'SHA256SUMS'),
        `${sha1}  demo-cli-1.2.3-aarch64-apple-darwin.tar.gz\n${sha2}  demo-cli-1.2.3-x86_64-unknown-linux-gnu.tar.gz\n`,
        'utf8',
      );
      const outputRb = path.join(filesDir, 'demo-cli.rb');
      execFileSync(
        'python3',
        [path.join(ghRendered.dir, '.github', 'actions', 'wyrd-homebrew-formula', 'generate.py')],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            FORMULA_SOURCE: 'github-release',
            GITHUB_REPOSITORY: 'wyrd-company/demo-cli',
            FORMULA_NAME: 'demo-cli',
            FORMULA_DESC: 'Demo CLI tool',
            FORMULA_HOMEPAGE: 'https://wyrd.foo/demo-cli',
            FORMULA_LICENSE: 'MIT',
            FORMULA_BINARY: 'demo',
            FORMULA_ARCHIVE_PREFIX: 'demo-cli',
            FORMULA_TEST_COMMAND: 'demo --version',
            RELEASE: 'v1.2.3',
            VERSION: '1.2.3',
            FILES_DIRECTORY: filesDir,
            OUTPUT: outputRb,
          },
        },
      );
      const rb = fs.readFileSync(outputRb, 'utf8');
      assert.match(rb, /class DemoCli < Formula/);
      assert.match(rb, new RegExp(`sha256 "${sha1}"`));
      assert.match(rb, new RegExp(`sha256 "${sha2}"`));
      assert.match(rb, /bin\.install "demo"/);
      assert.match(rb, /demo --version/);
    } finally {
      fs.rmSync(filesDir, { recursive: true, force: true });
    }
  } finally {
    ghRendered.cleanup();
  }

  // 2) homebrew (npm)
  const npmRendered = renderWyrdRelease({
    parts: ['homebrew'],
    releaseModel: WORKER_RELEASE_MODEL,
    answers: {
      homebrew_formula_name: 'demo-js',
      homebrew_description: 'Demo JS CLI',
      homebrew_homepage: 'https://wyrd.foo/demo-js',
      homebrew_license: 'MIT',
      homebrew_source: 'npm',
      homebrew_binary: 'demo-js',
      homebrew_npm_package: '@wyrd-company/demo-js',
      homebrew_test_command: 'demo-js --version',
    },
  });

  try {
    const npmDir = makeTempDir('brew-npm-');
    try {
      const tarballSha = 'a'.repeat(64);
      writeJson(path.join(npmDir, 'intentional-release-npm.json'), {
        packages: [
          {
            name: '@wyrd-company/demo-js',
            version: '2.0.0',
            sha256: tarballSha,
          },
        ],
      });
      const outputRb = path.join(npmDir, 'demo-js.rb');
      execFileSync(
        'python3',
        [path.join(npmRendered.dir, '.github', 'actions', 'wyrd-homebrew-formula', 'generate.py')],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            FORMULA_SOURCE: 'npm',
            GITHUB_REPOSITORY: 'wyrd-company/demo-js',
            FORMULA_NAME: 'demo-js',
            FORMULA_DESC: 'Demo JS CLI',
            FORMULA_HOMEPAGE: 'https://wyrd.foo/demo-js',
            FORMULA_LICENSE: 'MIT',
            FORMULA_BINARY: 'demo-js',
            FORMULA_NPM_PACKAGE: '@wyrd-company/demo-js',
            FORMULA_TEST_COMMAND: 'demo-js --version',
            RELEASE: 'v2.0.0',
            VERSION: '2.0.0',
            NPM_DIRECTORY: npmDir,
            OUTPUT: outputRb,
          },
        },
      );
      const rb = fs.readFileSync(outputRb, 'utf8');
      assert.match(rb, /class DemoJs < Formula/);
      assert.match(rb, /depends_on "node"/);
      assert.match(rb, new RegExp(`sha256 "${tarballSha}"`));
    } finally {
      fs.rmSync(npmDir, { recursive: true, force: true });
    }
  } finally {
    npmRendered.cleanup();
  }
});

test('scripts/bootstrap-terraform-repo.sh passes shellcheck and enforces Mode A two-pass gate, immutable/legacy OIDC sub_claim_prefix, seeded state, and Mode B', () => {
  execFileSync('shellcheck', [bootstrapScript], { encoding: 'utf8' });

  function runMockBootstrap({ state, args }) {
    const tmp = makeTempDir('bootstrap-mock-');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const stateFile = path.join(tmp, 'state.json');
    const logFile = path.join(tmp, 'calls.jsonl');
    writeJson(stateFile, state);
    fs.writeFileSync(logFile, '', 'utf8');

    const mockGh = `#!/usr/bin/env python3
import json, os, sys

state_file = os.environ["MOCK_STATE_FILE"]
log_file = os.environ["MOCK_LOG_FILE"]
args = sys.argv[1:]
stdin_data = sys.stdin.read() if not sys.stdin.isatty() else ""

with open(log_file, "a") as f:
    f.write(json.dumps({"tool": "gh", "args": args, "stdin": stdin_data}) + "\\n")

with open(state_file) as f:
    st = json.load(f)

method = "GET"
endpoint = None
jq_expr = None
fields = {}
i = 0
while i < len(args):
    a = args[i]
    if a == "api":
        i += 1
        continue
    if a in ("--method", "-X"):
        method = args[i + 1]
        i += 2
    elif a == "--jq":
        jq_expr = args[i + 1]
        i += 2
    elif a == "--input":
        i += 2
    elif a == "-f":
        k, v = args[i + 1].split("=", 1)
        fields[k] = v
        i += 2
    elif a.startswith("/"):
        endpoint = a
        i += 1
    else:
        i += 1

def out(obj):
    if jq_expr == ".id":
        print(obj["id"])
    else:
        print(json.dumps(obj))

if endpoint == f"/repos/{st['repo']}":
    out({"id": st["repo_id"], "default_branch": st["default_branch"]})
elif endpoint == f"/repos/{st['repo']}/actions/oidc/customization/sub":
    out(st["oidc"])
elif endpoint and endpoint.startswith("/users/"):
    out({"id": 1001})
elif endpoint and "/teams/" in endpoint:
    out({"id": 2002})
elif endpoint and endpoint.endswith("/deployment-branch-policies"):
    env_name = endpoint.split("/environments/")[1].split("/")[0]
    if method == "GET":
        out({"branch_policies": st.setdefault("branch_policies", {}).get(env_name, [])})
    elif method == "POST":
        body = json.loads(stdin_data)
        policies = st.setdefault("branch_policies", {}).setdefault(env_name, [])
        policies.append({"id": len(policies) + 1, "name": body["name"], "type": body["type"]})
        with open(state_file, "w") as f:
            json.dump(st, f)
        out(policies[-1])
elif endpoint and "/deployment-branch-policies/" in endpoint and method == "DELETE":
    env_name = endpoint.split("/environments/")[1].split("/")[0]
    pid = int(endpoint.rsplit("/", 1)[1])
    st["branch_policies"][env_name] = [p for p in st.get("branch_policies", {}).get(env_name, []) if p["id"] != pid]
    with open(state_file, "w") as f:
        json.dump(st, f)
elif endpoint and "/environments/" in endpoint and "/variables" in endpoint:
    if method == "PATCH":
        sys.exit(1)
    out({})
elif endpoint and "/actions/variables" in endpoint:
    if method == "PATCH":
        sys.exit(1)
    out({})
elif endpoint and "/environments/" in endpoint:
    env_name = endpoint.rsplit("/", 1)[1]
    if method == "PUT":
        body = json.loads(stdin_data)
        env_obj = st.setdefault("environments", {}).get(env_name, {})
        env_obj["deployment_branch_policy"] = body["deployment_branch_policy"]
        if "reviewers" in body:
            env_obj["protection_rules"] = [
                {
                    "type": "required_reviewers",
                    "reviewers": [{"type": r["type"], "reviewer": {"id": r["id"]}} for r in body["reviewers"]],
                }
            ]
        env_obj.setdefault("can_admins_bypass", st.get("default_can_admins_bypass", True))
        st["environments"][env_name] = env_obj
        with open(state_file, "w") as f:
            json.dump(st, f)
        out(env_obj)
    elif method == "GET":
        if env_name not in st.get("environments", {}):
            sys.exit(1)
        out(st["environments"][env_name])
else:
    out({})
`;

    const mockAz = `#!/usr/bin/env python3
import json, os, sys

state_file = os.environ["MOCK_STATE_FILE"]
log_file = os.environ["MOCK_LOG_FILE"]
args = sys.argv[1:]

with open(log_file, "a") as f:
    f.write(json.dumps({"tool": "az", "args": args}) + "\\n")

with open(state_file) as f:
    st = json.load(f)

if args[:2] == ["account", "show"]:
    print(json.dumps({"id": "sub-1234", "tenantId": "tenant-5678"}))
elif args[:3] == ["storage", "account", "show"]:
    if "--query" in args:
        print("/subscriptions/sub-1234/resourceGroups/rg-wyrd-terraform/providers/Microsoft.Storage/storageAccounts/stwyrdterraform")
    else:
        print(json.dumps({"id": "/subscriptions/sub-1234/resourceGroups/rg-wyrd-terraform/providers/Microsoft.Storage/storageAccounts/stwyrdterraform"}))
elif args[:3] == ["storage", "container", "exists"]:
    cname = args[args.index("--name") + 1]
    exists = cname in st.get("existing_containers", {})
    print("true" if exists else "false")
elif args[:3] == ["storage", "container", "create"]:
    cname = args[args.index("--name") + 1]
    if cname in st.get("race_containers", {}):
        if "--fail-on-exist" in args and not st.get("ignore_fail_on_exist", False):
            print("ContainerAlreadyExists", file=sys.stderr)
            sys.exit(1)
        st.setdefault("existing_containers", {})[cname] = st["race_containers"][cname]
        with open(state_file, "w") as f:
            json.dump(st, f)
        print(json.dumps({"created": False}))
    else:
        meta = {}
        if "--metadata" in args:
            idx = args.index("--metadata") + 1
            while idx < len(args) and not args[idx].startswith("--"):
                if "=" in args[idx]:
                    k, v = args[idx].split("=", 1)
                    meta[k] = v
                idx += 1
        st.setdefault("existing_containers", {})[cname] = meta
        with open(state_file, "w") as f:
            json.dump(st, f)
        print(json.dumps({"created": True}))
elif args[:4] == ["storage", "container", "metadata", "show"]:
    cname = args[args.index("--name") + 1]
    print(json.dumps(st.get("existing_containers", {}).get(cname, {})))
elif args[:3] == ["storage", "blob", "exists"]:
    cname = args[args.index("--container-name") + 1]
    exists = cname in st.get("existing_blobs", [])
    print("true" if exists else "false")
elif args[:2] == ["identity", "show"]:
    name = args[args.index("--name") + 1]
    if name in st.get("existing_identities", {}):
        print(json.dumps(st["existing_identities"][name]))
    else:
        sys.exit(1)
elif args[:2] == ["identity", "create"]:
    name = args[args.index("--name") + 1]
    print(json.dumps({
        "id": f"/subscriptions/sub-1234/resourceGroups/rg-wyrd-terraform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/{name}",
        "clientId": f"client-{name}",
        "principalId": f"principal-{name}",
    }))
elif args[:2] == ["keyvault", "show"]:
    name = args[args.index("--name") + 1]
    if name in st.get("existing_keyvaults", {}):
        print(json.dumps(st["existing_keyvaults"][name]))
    else:
        sys.exit(1)
elif args[:2] == ["keyvault", "create"]:
    name = args[args.index("--name") + 1]
    print(json.dumps({
        "id": f"/subscriptions/sub-1234/resourceGroups/rg-wyrd-terraform/providers/Microsoft.KeyVault/vaults/{name}",
        "properties": {"vaultUri": f"https://{name}.vault.azure.net/"},
    }))
else:
    print("{}")
`;

    fs.writeFileSync(path.join(binDir, 'gh'), mockGh, { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, 'az'), mockAz, { mode: 0o755 });

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      MOCK_STATE_FILE: stateFile,
      MOCK_LOG_FILE: logFile,
    };

    try {
      const stdout = execFileSync(bootstrapScript, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const calls = fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return { ok: true, stdout, calls, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
    } catch (err) {
      const calls = fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return {
        ok: false,
        stdout: err.stdout || '',
        stderr: err.stderr || '',
        calls,
        cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
      };
    }
  }

  // Case A: Pass 1 (can_admins_bypass: true) stops cleanly BEFORE creating any Entra FICs
  const pass1 = runMockBootstrap({
    state: {
      repo: 'wyrd-company/demo-app',
      repo_id: 1469812157,
      default_branch: 'main',
      oidc: {
        use_default: true,
        use_immutable_subject: true,
        sub_claim_prefix: 'repo:wyrd-company@223966433/demo-app@1469812157',
      },
      default_can_admins_bypass: true,
    },
    args: [
      '--repo',
      'wyrd-company/demo-app',
      '--environments',
      'staging production',
      '--use-environments=true',
      '--approval-path=github-environment',
      '--prod-reviewers',
      'boblangley,team:maintainers',
    ],
  });
  try {
    assert.equal(pass1.ok, true, `Pass 1 should exit cleanly: ${pass1.stderr}`);
    assert.match(pass1.stdout, /Disable Admin Bypass/);
    assert.match(pass1.stdout, /https:\/\/github\.com\/wyrd-company\/demo-app\/settings\/environments/);
    assert.equal(
      pass1.calls.filter((c) => c.tool === 'az').length,
      0,
      'Pass 1 must NOT make any Azure or Entra FIC calls before can_admins_bypass == false',
    );
  } finally {
    pass1.cleanup();
  }

  // Case B: Pass 2 (can_admins_bypass: false, immutable sub_claim_prefix, one existing state blob)
  const pass2 = runMockBootstrap({
    state: {
      repo: 'wyrd-company/demo-app',
      repo_id: 1469812157,
      default_branch: 'main',
      oidc: {
        use_default: true,
        use_immutable_subject: true,
        sub_claim_prefix: 'repo:wyrd-company@223966433/demo-app@1469812157',
      },
      environments: {
        'terraform-production': {
          deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
          protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { id: 1001 } }] }],
          can_admins_bypass: false,
        },
      },
      default_can_admins_bypass: false,
      existing_containers: {
        'tfstate-demo-app-1469812157-staging': { wyrd_repo_id: '1469812157', wyrd_repo: 'wyrd-company/demo-app' },
      },
      existing_blobs: ['tfstate-demo-app-1469812157-staging'],
    },
    args: [
      '--repo',
      'wyrd-company/demo-app',
      '--environments',
      'staging production',
      '--use-environments=true',
      '--approval-path=github-environment',
      '--cloudflare-account-id',
      'cf-acct-123',
    ],
  });
  try {
    assert.equal(pass2.ok, true, `Pass 2 failed: ${pass2.stderr}`);
    const azCalls = pass2.calls.filter((c) => c.tool === 'az');
    // Only production blob should be uploaded (staging already existed with matching repo_id)
    const blobUploads = azCalls.filter((c) => c.args.slice(0, 3).join(' ') === 'storage blob upload');
    assert.equal(blobUploads.length, 1);
    assert.ok(blobUploads[0].args.includes('tfstate-demo-app-1469812157-production'));
    assert.ok(blobUploads[0].args.includes('--if-none-match'));

    // Identities include immutable repo_id discriminator
    const idCreates = azCalls.filter((c) => c.args.slice(0, 2).join(' ') === 'identity create');
    assert.equal(idCreates.length, 3);
    assert.ok(idCreates.every((c) => c.args[c.args.indexOf('--name') + 1].endsWith('-1469812157')));

    // Mode A environments receive TERRAFORM_STATE_RESOURCE_GROUP and TERRAFORM_STATE_STORAGE_ACCOUNT
    const ghCalls = pass2.calls.filter((c) => c.tool === 'gh');
    for (const ghEnv of ['terraform-plan', 'terraform-staging', 'terraform-production']) {
      assert.ok(
        ghCalls.some(
          (c) =>
            c.args.some((a) => a.includes(`/environments/${ghEnv}/variables`)) &&
            c.args.includes('name=TERRAFORM_STATE_RESOURCE_GROUP') &&
            c.args.includes('value=rg-wyrd-terraform'),
        ),
        `expected TERRAFORM_STATE_RESOURCE_GROUP on ${ghEnv}`,
      );
      assert.ok(
        ghCalls.some(
          (c) =>
            c.args.some((a) => a.includes(`/environments/${ghEnv}/variables`)) &&
            c.args.includes('name=TERRAFORM_STATE_STORAGE_ACCOUNT') &&
            c.args.includes('value=stwyrdterraform'),
        ),
        `expected TERRAFORM_STATE_STORAGE_ACCOUNT on ${ghEnv}`,
      );
    }

    // Flexible FICs use immutable sub_claim_prefix and reusable job_workflow_ref
    const ficCalls = azCalls.filter((c) => c.args[0] === 'rest');
    assert.equal(ficCalls.length, 3);
    const ficBodies = ficCalls.map((c) => c.args[c.args.indexOf('--body') + 1]);
    assert.ok(
      ficBodies.some((b) =>
        b.includes('repo:wyrd-company@223966433/demo-app@1469812157:environment:terraform-plan') &&
        b.includes('wyrd-company/demo-app/.github/workflows/terraform-plan-exec.yml@refs/heads/main'),
      ),
    );
    assert.ok(
      ficBodies.some((b) =>
        b.includes('repo:wyrd-company@223966433/demo-app@1469812157:environment:terraform-production') &&
        b.includes('wyrd-company/demo-app/.github/workflows/terraform-apply-production.yml@refs/heads/main'),
      ),
    );

    // Three separate Key Vaults (plan + staging + production)
    const kvCreates = azCalls.filter((c) => c.args.slice(0, 2).join(' ') === 'keyvault create');
    assert.equal(kvCreates.length, 3);
  } finally {
    pass2.cleanup();
  }

  // Case C: Legacy sub_claim_prefix + Mode B (private GitHub Free, --use-environments=false)
  const modeB = runMockBootstrap({
    state: {
      repo: 'wyrd-company/legacy-pages',
      repo_id: 777,
      default_branch: 'main',
      oidc: {
        use_default: true,
        use_immutable_subject: false,
        sub_claim_prefix: 'repo:wyrd-company/legacy-pages',
      },
    },
    args: [
      '--repo',
      'wyrd-company/legacy-pages',
      '--environments',
      'github-pages',
      '--state-container-prefix',
      'tfstate-legacy-custom',
      '--use-environments=false',
      '--approval-path=service',
      '--allow-unreleased-service-approval',
    ],
  });
  try {
    assert.equal(modeB.ok, true, `Mode B failed: ${modeB.stderr}`);
    const ghCalls = modeB.calls.filter((c) => c.tool === 'gh');
    assert.equal(
      ghCalls.filter((c) => c.args.some((a) => a.includes('/environments/'))).length,
      0,
      'Mode B must not touch GitHub Environments',
    );
    const repoVarCalls = ghCalls.filter((c) => c.args.some((a) => a.includes('/actions/variables')));
    assert.ok(repoVarCalls.some((c) => c.args.includes('name=TERRAFORM_STATE_RESOURCE_GROUP')));
    assert.ok(repoVarCalls.some((c) => c.args.includes('name=TERRAFORM_STATE_STORAGE_ACCOUNT')));
    assert.ok(repoVarCalls.some((c) => c.args.includes('name=TERRAFORM_PLAN_AZURE_CLIENT_ID')));
    assert.ok(repoVarCalls.some((c) => c.args.includes('name=TERRAFORM_GITHUB_PAGES_AZURE_CLIENT_ID')));
    assert.ok(repoVarCalls.some((c) => c.args.includes('name=TERRAFORM_GITHUB_PAGES_KEY_VAULT_URL')));
    const containerCreates = modeB.calls.filter(
      (c) => c.tool === 'az' && c.args.slice(0, 3).join(' ') === 'storage container create',
    );
    assert.ok(containerCreates.some((c) => c.args.includes('tfstate-legacy-custom-github-pages')));

    const ficCalls = modeB.calls.filter((c) => c.tool === 'az' && c.args[0] === 'rest');
    assert.equal(ficCalls.length, 2);
    const ficBodies = ficCalls.map((c) => c.args[c.args.indexOf('--body') + 1]);
    assert.ok(
      ficBodies.some((b) =>
        b.includes('repo:wyrd-company/legacy-pages:ref:refs/heads/main') &&
        b.includes('wyrd-company/legacy-pages/.github/workflows/terraform-apply-github-pages.yml@refs/heads/main'),
      ),
    );
  } finally {
    modeB.cleanup();
  }

  // Case D: Fail closed when use_default == false
  const badOidc = runMockBootstrap({
    state: {
      repo: 'wyrd-company/custom-oidc',
      repo_id: 888,
      default_branch: 'main',
      oidc: {
        use_default: false,
        include_claim_keys: ['repository'],
      },
    },
    args: ['--repo', 'wyrd-company/custom-oidc', '--use-environments=false', '--allow-unreleased-service-approval'],
  });
  try {
    assert.equal(badOidc.ok, false);
    assert.match(badOidc.stderr, /use_default != true/);
    assert.equal(badOidc.calls.filter((c) => c.tool === 'az').length, 0);
  } finally {
    badOidc.cleanup();
  }

  // Case E: Fail closed on reserved environment name 'plan'
  const planEnv = runMockBootstrap({
    state: { repo: 'wyrd-company/demo-app', repo_id: 111, default_branch: 'main', oidc: { use_default: true, sub_claim_prefix: 'repo:wyrd-company/demo-app' } },
    args: ['--repo', 'wyrd-company/demo-app', '--environments', 'plan production'],
  });
  try {
    assert.equal(planEnv.ok, false);
    assert.match(planEnv.stderr, /reserved/);
    assert.equal(planEnv.calls.length, 0);
  } finally {
    planEnv.cleanup();
  }

  // Case F: Fail closed on --approval-path=service without --allow-unreleased-service-approval
  const gatedService = runMockBootstrap({
    state: { repo: 'wyrd-company/demo-app', repo_id: 111, default_branch: 'main', oidc: { use_default: true, sub_claim_prefix: 'repo:wyrd-company/demo-app' } },
    args: ['--repo', 'wyrd-company/demo-app', '--use-environments=false'],
  });
  try {
    assert.equal(gatedService.ok, false);
    assert.match(gatedService.stderr, /intentional-release#250/);
    assert.equal(gatedService.calls.length, 0);
  } finally {
    gatedService.cleanup();
  }

  // Case G: Fail closed on ownership mismatch for an existing custom-named container before RBAC/FIC mutation
  const stolenContainer = runMockBootstrap({
    state: {
      repo: 'other-org/demo-app',
      repo_id: 999999,
      default_branch: 'main',
      oidc: {
        use_default: true,
        use_immutable_subject: true,
        sub_claim_prefix: 'repo:other-org@1/demo-app@999999',
      },
      existing_containers: {
        'tfstate-shared-staging': { wyrd_repo_id: '1469812157', wyrd_repo: 'wyrd-company/demo-app' },
      },
    },
    args: [
      '--repo',
      'other-org/demo-app',
      '--environments',
      'staging',
      '--state-container-prefix',
      'tfstate-shared',
      '--use-environments=false',
      '--approval-path=service',
      '--allow-unreleased-service-approval',
    ],
  });
  try {
    assert.equal(stolenContainer.ok, false);
    assert.match(stolenContainer.stderr, /wyrd_repo_id='1469812157'/);
    // Must not grant RBAC on the colliding container
    assert.equal(
      stolenContainer.calls.filter(
        (c) => c.tool === 'az' && c.args.slice(0, 3).join(' ') === 'role assignment create' && c.args.some((a) => a.includes('tfstate-shared-staging')),
      ).length,
      0,
    );
  } finally {
    stolenContainer.cleanup();
  }

  // Case H: Concurrent creation race (exists=false, create returns created=false for foreign container)
  // Must pass --fail-on-exist AND reject on post-create metadata check before seeding or Blob RBAC
  for (const ignoreFailOnExist of [false, true]) {
    const race = runMockBootstrap({
      state: {
        repo: 'other-org/race-app',
        repo_id: 888888,
        default_branch: 'main',
        oidc: {
          use_default: true,
          use_immutable_subject: true,
          sub_claim_prefix: 'repo:other-org@1/race-app@888888',
        },
        race_containers: {
          'tfstate-race-staging': { wyrd_repo_id: '1469812157', wyrd_repo: 'wyrd-company/demo-app' },
        },
        ignore_fail_on_exist: ignoreFailOnExist,
      },
      args: [
        '--repo',
        'other-org/race-app',
        '--environments',
        'staging',
        '--state-container-prefix',
        'tfstate-race',
        '--use-environments=false',
        '--approval-path=service',
        '--allow-unreleased-service-approval',
      ],
    });
    try {
      assert.equal(race.ok, false, `race (ignore_fail_on_exist=${ignoreFailOnExist}) must fail closed`);
      const creates = race.calls.filter((c) => c.tool === 'az' && c.args.slice(0, 3).join(' ') === 'storage container create');
      assert.ok(creates.some((c) => c.args.includes('--fail-on-exist')), 'must pass --fail-on-exist');
      assert.equal(
        race.calls.filter((c) => c.tool === 'az' && c.args.slice(0, 3).join(' ') === 'storage blob upload').length,
        0,
        'must NOT upload state blob into foreign container',
      );
      assert.equal(
        race.calls.filter((c) => c.tool === 'az' && c.args.slice(0, 3).join(' ') === 'role assignment create' && c.args.some((a) => a.includes('tfstate-race-staging'))).length,
        0,
        'must NOT grant Blob RBAC on foreign container',
      );
    } finally {
      race.cleanup();
    }
  }
});
