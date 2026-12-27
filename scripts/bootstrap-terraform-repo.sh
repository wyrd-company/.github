#!/usr/bin/env bash
set -euo pipefail

# Idempotent Azure + GitHub bootstrapper for repository-owned Terraform infra/ directories.
# Implements wyrd-company/.github docs/technical-designs/terraform-execution.yml.

usage() {
  cat <<'EOF'
Usage: scripts/bootstrap-terraform-repo.sh --repo <owner/repo> [options]

Options:
  --repo <owner/repo>              Target GitHub repository (required).
  --environments <list>            Space- or comma-separated environments (default: "staging production").
                                   The final (or sole) entry is treated as the production destination.
  --use-environments <true|false>  Use GitHub Environments (Mode A, default: true) or repository variables
                                   only for private GitHub Free repositories (Mode B, false).
  --approval-path <path>           Production approval path: github-environment | service.
                                   Defaults to github-environment when --use-environments=true,
                                   and service when --use-environments=false.
  --prod-reviewers <list>          Comma-separated GitHub reviewers for terraform-<prod_env> on
                                   github-environment (user:<login>, team:<slug>, or <login>).
  --subscription-id <uuid>         Azure subscription ID (defaults to active az account).
  --tenant-id <uuid>               Azure tenant ID (defaults to active az account).
  --resource-group <name>          Azure resource group (default: rg-wyrd-terraform).
  --storage-account <name>         Shared Azure state storage account (default: stwyrdterraform).
  --location <region>              Azure region for created resources (default: eastus2).
  --state-container-prefix <pfx>   Container prefix (default: tfstate-<repo-slug>-<repo-id>).
  --cloudflare-account-id <id>     Optional non-secret CLOUDFLARE_ACCOUNT_ID variable value.
  --allow-unreleased-service-approval
                                   Explicit opt-in required when --approval-path=service (or
                                   --use-environments=false) before wyrd-company/intentional-release#250
                                   ships /v1/terraform-approvals*.
  --dry-run                        Print planned operations without mutating Azure or GitHub.
  -h, --help                       Show this help message.
EOF
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

info() {
  printf '==> %s\n' "$*"
}

REPO=""
ENVIRONMENTS_RAW="staging production"
USE_ENVIRONMENTS="true"
APPROVAL_PATH=""
PROD_REVIEWERS_RAW=""
SUBSCRIPTION_ID="${AZURE_SUBSCRIPTION_ID:-}"
TENANT_ID="${AZURE_TENANT_ID:-}"
RESOURCE_GROUP="rg-wyrd-terraform"
STORAGE_ACCOUNT="stwyrdterraform"
LOCATION="eastus2"
STATE_CONTAINER_PREFIX=""
CLOUDFLARE_ACCOUNT_ID=""
ALLOW_UNRELEASED_SERVICE_APPROVAL="false"
DRY_RUN="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      REPO="${2:-}"
      shift 2
      ;;
    --repo=*)
      REPO="${1#*=}"
      shift
      ;;
    --environments)
      ENVIRONMENTS_RAW="${2:-}"
      shift 2
      ;;
    --environments=*)
      ENVIRONMENTS_RAW="${1#*=}"
      shift
      ;;
    --use-environments)
      USE_ENVIRONMENTS="${2:-}"
      shift 2
      ;;
    --use-environments=*)
      USE_ENVIRONMENTS="${1#*=}"
      shift
      ;;
    --approval-path)
      APPROVAL_PATH="${2:-}"
      shift 2
      ;;
    --approval-path=*)
      APPROVAL_PATH="${1#*=}"
      shift
      ;;
    --prod-reviewers)
      PROD_REVIEWERS_RAW="${2:-}"
      shift 2
      ;;
    --prod-reviewers=*)
      PROD_REVIEWERS_RAW="${1#*=}"
      shift
      ;;
    --subscription-id)
      SUBSCRIPTION_ID="${2:-}"
      shift 2
      ;;
    --subscription-id=*)
      SUBSCRIPTION_ID="${1#*=}"
      shift
      ;;
    --tenant-id)
      TENANT_ID="${2:-}"
      shift 2
      ;;
    --tenant-id=*)
      TENANT_ID="${1#*=}"
      shift
      ;;
    --resource-group)
      RESOURCE_GROUP="${2:-}"
      shift 2
      ;;
    --resource-group=*)
      RESOURCE_GROUP="${1#*=}"
      shift
      ;;
    --storage-account)
      STORAGE_ACCOUNT="${2:-}"
      shift 2
      ;;
    --storage-account=*)
      STORAGE_ACCOUNT="${1#*=}"
      shift
      ;;
    --location)
      LOCATION="${2:-}"
      shift 2
      ;;
    --location=*)
      LOCATION="${1#*=}"
      shift
      ;;
    --state-container-prefix)
      STATE_CONTAINER_PREFIX="${2:-}"
      shift 2
      ;;
    --state-container-prefix=*)
      STATE_CONTAINER_PREFIX="${1#*=}"
      shift
      ;;
    --cloudflare-account-id)
      CLOUDFLARE_ACCOUNT_ID="${2:-}"
      shift 2
      ;;
    --cloudflare-account-id=*)
      CLOUDFLARE_ACCOUNT_ID="${1#*=}"
      shift
      ;;
    --allow-unreleased-service-approval)
      ALLOW_UNRELEASED_SERVICE_APPROVAL="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown argument: $1"
      ;;
  esac
done

[[ -n "$REPO" ]] || die "--repo <owner/repo> is required"
[[ "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "Invalid --repo format: $REPO (expected owner/repo)"
[[ "$USE_ENVIRONMENTS" == "true" || "$USE_ENVIRONMENTS" == "false" ]] || die "--use-environments must be true or false"

if [[ -z "$APPROVAL_PATH" ]]; then
  if [[ "$USE_ENVIRONMENTS" == "true" ]]; then
    APPROVAL_PATH="github-environment"
  else
    APPROVAL_PATH="service"
  fi
fi

[[ "$APPROVAL_PATH" == "github-environment" || "$APPROVAL_PATH" == "service" ]] || die "--approval-path must be github-environment or service"
if [[ "$USE_ENVIRONMENTS" == "false" && "$APPROVAL_PATH" != "service" ]]; then
  die "--use-environments=false requires --approval-path=service (GitHub Environments are unavailable on private GitHub Free repositories)"
fi
if [[ "$APPROVAL_PATH" == "service" && "$ALLOW_UNRELEASED_SERVICE_APPROVAL" != "true" ]]; then
  die "Service-backed Terraform production approval (including private GitHub Free Mode B) is gated until wyrd-company/intentional-release#250 ships /v1/terraform-approvals*. Re-run with --allow-unreleased-service-approval only for preview testing."
fi

for cmd in gh az jq python3; do
  command -v "$cmd" >/dev/null 2>&1 || die "Required tool not found on PATH: $cmd"
done

OWNER="${REPO%%/*}"
REPO_NAME="${REPO#*/}"
REPO_SLUG="$(printf '%s' "$REPO_NAME" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9-]+/-/g; s/^-+//; s/-+$//')"
[[ -n "$REPO_SLUG" ]] || die "Could not derive repository slug from $REPO_NAME"

# Parse environments (accept spaces or commas).
ENVIRONMENTS_NORM="$(printf '%s' "$ENVIRONMENTS_RAW" | tr ',' ' ')"
read -r -a ENVIRONMENTS <<<"$ENVIRONMENTS_NORM"
[[ "${#ENVIRONMENTS[@]}" -gt 0 ]] || die "--environments must contain at least one environment"
for env_name in "${ENVIRONMENTS[@]}"; do
  [[ "$env_name" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "Invalid environment name: $env_name"
  if [[ "$env_name" == "plan" ]]; then
    die "Environment name 'plan' is reserved for the read-only terraform-plan identity and environment."
  fi
done
PROD_ENV="${ENVIRONMENTS[$((${#ENVIRONMENTS[@]} - 1))]}"

short_hash() {
  python3 -c 'import hashlib, sys; print(hashlib.sha256(sys.argv[1].encode()).hexdigest()[:int(sys.argv[2])])' "$1" "$2"
}

kv_name_for() {
  local role="$1"
  local suffix="$2"
  local clean_slug clean_suffix digest
  clean_slug="$(printf '%s' "$REPO_SLUG" | tr -cd 'a-z0-9' | cut -c1-8)"
  clean_suffix="$(printf '%s' "$suffix" | tr -cd 'a-z0-9' | cut -c1-4)"
  digest="$(short_hash "${REPO_ID}:${role}:${suffix}" 5)"
  if [[ "$role" == "plan" ]]; then
    printf 'kvtfp%s%s' "$clean_slug" "$digest" | cut -c1-24
  else
    printf 'kvtfa%s%s%s' "$clean_slug" "$clean_suffix" "$digest" | cut -c1-24
  fi
}

default_container_prefix() {
  local max_env_len=0 env_n
  for env_n in "${ENVIRONMENTS[@]}"; do
    if ((${#env_n} > max_env_len)); then
      max_env_len=${#env_n}
    fi
  done
  local suffix="-${REPO_ID}"
  # Azure container names are <= 63 chars: "tfstate-" + slug + "-" + repo_id + "-" + env
  local budget=$((63 - 8 - ${#suffix} - 1 - max_env_len))
  if ((budget < 1)); then
    printf 'tfstate-%s' "$REPO_ID" | cut -c1-50
    return 0
  fi
  local trimmed
  trimmed="$(printf '%s' "$REPO_SLUG" | cut -c1-"$budget" | sed -E 's/-+$//')"
  printf 'tfstate-%s-%s' "${trimmed:-repo}" "$REPO_ID"
}

identity_name_for() {
  local role_part="$1"
  local prefix="id-tf-${role_part}-"
  local suffix="-${REPO_ID}"
  local budget=$((128 - ${#prefix} - ${#suffix}))
  local trimmed
  trimmed="$(printf '%s' "$REPO_SLUG" | cut -c1-"$budget" | sed -E 's/-+$//')"
  printf '%s%s%s' "$prefix" "${trimmed:-repo}" "$suffix"
}

env_var_key() {
  printf '%s' "$1" | tr '[:lower:]-' '[:upper:]_'
}

set_repo_variable() {
  local name="$1"
  local value="$2"
  if [[ "$DRY_RUN" == "true" ]]; then
    info "[dry-run] set repo variable ${name}=${value}"
    return 0
  fi
  if gh api --method PATCH "/repos/${REPO}/actions/variables/${name}" -f "name=${name}" -f "value=${value}" >/dev/null 2>&1; then
    return 0
  fi
  gh api --method POST "/repos/${REPO}/actions/variables" -f "name=${name}" -f "value=${value}" >/dev/null
}

set_env_variable() {
  local env_name="$1"
  local name="$2"
  local value="$3"
  if [[ "$DRY_RUN" == "true" ]]; then
    info "[dry-run] set environment ${env_name} variable ${name}=${value}"
    return 0
  fi
  if gh api --method PATCH "/repos/${REPO}/environments/${env_name}/variables/${name}" -f "name=${name}" -f "value=${value}" >/dev/null 2>&1; then
    return 0
  fi
  gh api --method POST "/repos/${REPO}/environments/${env_name}/variables" -f "name=${name}" -f "value=${value}" >/dev/null
}

# Step 1: Query live GitHub repository metadata and OIDC subject customization.
info "Querying GitHub repository metadata and live OIDC sub_claim_prefix for ${REPO}"
repo_json="$(gh api "/repos/${REPO}")"
REPO_ID="$(printf '%s' "$repo_json" | jq -r '.id // empty')"
DEFAULT_BRANCH="$(printf '%s' "$repo_json" | jq -r '.default_branch // empty')"
[[ -n "$REPO_ID" && "$REPO_ID" =~ ^[0-9]+$ ]] || die "Failed to read numeric repository id for ${REPO}"
[[ -n "$DEFAULT_BRANCH" ]] || die "Failed to read default_branch for ${REPO}"

oidc_json="$(gh api "/repos/${REPO}/actions/oidc/customization/sub")"
use_default="$(printf '%s' "$oidc_json" | jq -r 'if .use_default == true then "true" else "false" end')"
SUB_CLAIM_PREFIX="$(printf '%s' "$oidc_json" | jq -r '.sub_claim_prefix // empty')"

if [[ "$use_default" != "true" ]]; then
  die "Repository ${REPO} has a non-default OIDC subject template (use_default != true). Reset GitHub OIDC customization to default before bootstrapping Terraform federation."
fi
if [[ -z "$SUB_CLAIM_PREFIX" ]]; then
  die "GitHub API /repos/${REPO}/actions/oidc/customization/sub did not return sub_claim_prefix; refusing to hardcode repo:<owner>/<repo>."
fi

info "Repository ID: ${REPO_ID}, default branch: ${DEFAULT_BRANCH}, sub_claim_prefix: ${SUB_CLAIM_PREFIX}"
if [[ -z "$STATE_CONTAINER_PREFIX" ]]; then
  STATE_CONTAINER_PREFIX="$(default_container_prefix)"
fi
info "Environments: ${ENVIRONMENTS[*]} (production destination: ${PROD_ENV}; state-container-prefix=${STATE_CONTAINER_PREFIX}; use-environments=${USE_ENVIRONMENTS}; approval-path=${APPROVAL_PATH})"

# Step 2 (Mode A only): Provision GitHub Environments, deployment branch policies, and prod reviewers,
# and verify read-back (including can_admins_bypass == false on github-environment) STRICTLY BEFORE
# creating or updating any Entra Flexible Federated Identity Credentials.
if [[ "$USE_ENVIRONMENTS" == "true" ]]; then
  GH_ENVS=("terraform-plan")
  for env_name in "${ENVIRONMENTS[@]}"; do
    GH_ENVS+=("terraform-${env_name}")
  done

  resolve_prod_reviewers_json() {
    local raw="$1"
    if [[ -n "$raw" ]]; then
      local items=()
      local old_ifs="$IFS"
      IFS=','
      read -r -a items <<<"$raw"
      IFS="$old_ifs"
      local reviewers_json="[]"
      local entry kind slug resolved_id
      for entry in "${items[@]}"; do
        entry="$(printf '%s' "$entry" | xargs)"
        [[ -n "$entry" ]] || continue
        if [[ "$entry" == team:* ]]; then
          kind="Team"
          slug="${entry#team:}"
          resolved_id="$(gh api "/orgs/${OWNER}/teams/${slug}" --jq '.id')"
        elif [[ "$entry" == user:* ]]; then
          kind="User"
          slug="${entry#user:}"
          resolved_id="$(gh api "/users/${slug}" --jq '.id')"
        else
          kind="User"
          slug="$entry"
          resolved_id="$(gh api "/users/${slug}" --jq '.id')"
        fi
        [[ -n "$resolved_id" && "$resolved_id" =~ ^[0-9]+$ ]] || die "Could not resolve reviewer '${entry}' to a GitHub numeric ID"
        reviewers_json="$(printf '%s' "$reviewers_json" | jq --arg type "$kind" --argjson id "$resolved_id" '. + [{"type": $type, "id": $id}]')"
      done
      [[ "$(printf '%s' "$reviewers_json" | jq 'length')" -gt 0 ]] || die "--prod-reviewers resolved to an empty reviewer list"
      printf '%s' "$reviewers_json"
      return 0
    fi

    # Re-run without --prod-reviewers: preserve existing required_reviewers if already configured.
    local existing_json
    existing_json="$(gh api "/repos/${REPO}/environments/terraform-${PROD_ENV}" 2>/dev/null || true)"
    if [[ -n "$existing_json" ]]; then
      local existing_reviewers
      existing_reviewers="$(printf '%s' "$existing_json" | jq -c '[.protection_rules[]? | select(.type == "required_reviewers") | .reviewers[]? | {type: .type, id: .reviewer.id}]')"
      if [[ "$(printf '%s' "$existing_reviewers" | jq 'length')" -gt 0 ]]; then
        printf '%s' "$existing_reviewers"
        return 0
      fi
    fi

    die "Fresh --approval-path=github-environment onboarding requires --prod-reviewers <user-or-team,...> for terraform-${PROD_ENV}."
  }

  for gh_env in "${GH_ENVS[@]}"; do
    info "Ensuring GitHub Environment ${gh_env} restricts deployments exclusively to ${DEFAULT_BRANCH}"
    env_payload='{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
    if [[ "$APPROVAL_PATH" == "github-environment" && "$gh_env" == "terraform-${PROD_ENV}" ]]; then
      reviewers_json="$(resolve_prod_reviewers_json "$PROD_REVIEWERS_RAW")"
      env_payload="$(jq -nc --argjson reviewers "$reviewers_json" '{deployment_branch_policy:{protected_branches:false,custom_branch_policies:true},reviewers:$reviewers}')"
    fi

    if [[ "$DRY_RUN" == "true" ]]; then
      info "[dry-run] PUT /repos/${REPO}/environments/${gh_env} payload=${env_payload}"
      info "[dry-run] ensure sole deployment branch policy: {name: ${DEFAULT_BRANCH}, type: branch}"
    else
      printf '%s' "$env_payload" | gh api --method PUT "/repos/${REPO}/environments/${gh_env}" --input - >/dev/null

      policies_json="$(gh api "/repos/${REPO}/environments/${gh_env}/deployment-branch-policies")"
      has_default="false"
      while IFS=$'\t' read -r pid pname ptype; do
        [[ -n "$pid" ]] || continue
        if [[ "$pname" == "$DEFAULT_BRANCH" && "$ptype" == "branch" ]]; then
          has_default="true"
        else
          gh api --method DELETE "/repos/${REPO}/environments/${gh_env}/deployment-branch-policies/${pid}" >/dev/null
        fi
      done < <(printf '%s' "$policies_json" | jq -r '.branch_policies[]? | [.id, .name, .type] | @tsv')

      if [[ "$has_default" != "true" ]]; then
        jq -nc --arg name "$DEFAULT_BRANCH" '{name: $name, type: "branch"}' \
          | gh api --method POST "/repos/${REPO}/environments/${gh_env}/deployment-branch-policies" --input - >/dev/null
      fi
    fi
  done

  if [[ "$DRY_RUN" != "true" ]]; then
    info "Verifying Mode A GitHub Environment policies via read-back BEFORE creating Entra FICs"
    for gh_env in "${GH_ENVS[@]}"; do
      rb_env="$(gh api "/repos/${REPO}/environments/${gh_env}")"
      rb_policies="$(gh api "/repos/${REPO}/environments/${gh_env}/deployment-branch-policies")"

      policy_ok="$(printf '%s' "$rb_env" | jq -r '(.deployment_branch_policy.protected_branches == false and .deployment_branch_policy.custom_branch_policies == true)')"
      branches_ok="$(printf '%s' "$rb_policies" | jq -r --arg br "$DEFAULT_BRANCH" '((.branch_policies // []) | length == 1 and .[0].name == $br and .[0].type == "branch")')"
      if [[ "$policy_ok" != "true" || "$branches_ok" != "true" ]]; then
        die "GitHub Environment ${gh_env} did not read back default-branch-only policy (${DEFAULT_BRANCH}). Aborting BEFORE creating Entra FICs. For private GitHub Free repositories without configurable environments, re-run with --use-environments=false --approval-path=service."
      fi

      if [[ "$APPROVAL_PATH" == "github-environment" && "$gh_env" == "terraform-${PROD_ENV}" ]]; then
        has_reviewers="$(printf '%s' "$rb_env" | jq -r '[.protection_rules[]? | select(.type == "required_reviewers") | .reviewers[]?] | length > 0')"
        can_bypass="$(printf '%s' "$rb_env" | jq -r 'if has("can_admins_bypass") then (.can_admins_bypass | tostring) else "true" end')"
        if [[ "$has_reviewers" != "true" ]]; then
          die "GitHub Environment terraform-${PROD_ENV} does not enforce required_reviewers on read-back. Aborting BEFORE creating Entra FICs."
        fi
        if [[ "$can_bypass" != "false" ]]; then
          cat <<EOF

[ACTION REQUIRED — Pass 1 complete; no Entra Federated Identity Credentials created yet]
GitHub Environment terraform-${PROD_ENV} currently reports can_admins_bypass=${can_bypass}.
GitHub's API cannot toggle admin bypass directly. Complete the one-time Disable Admin Bypass step:

  1. Open: https://github.com/${REPO}/settings/environments
  2. Select environment: terraform-${PROD_ENV}
  3. Uncheck "Allow administrators to bypass configured protection rules" and save.
  4. Re-run this exact idempotent bootstrap command (Pass 2) to verify read-back and provision Azure/Entra resources.
EOF
          exit 0
        fi
      fi
    done
    info "Mode A read-back verified (default-branch-only policies and production reviewer enforcement confirmed)"
  fi
fi

# Resolve Azure subscription and tenant IDs if not supplied.
if [[ -z "$SUBSCRIPTION_ID" || -z "$TENANT_ID" ]]; then
  if [[ "$DRY_RUN" == "true" ]]; then
    SUBSCRIPTION_ID="${SUBSCRIPTION_ID:-<azure-subscription-id>}"
    TENANT_ID="${TENANT_ID:-<azure-tenant-id>}"
  else
    account_json="$(az account show -o json)"
    SUBSCRIPTION_ID="${SUBSCRIPTION_ID:-$(printf '%s' "$account_json" | jq -r '.id // empty')}"
    TENANT_ID="${TENANT_ID:-$(printf '%s' "$account_json" | jq -r '.tenantId // empty')}"
  fi
fi
[[ -n "$SUBSCRIPTION_ID" ]] || die "Could not determine Azure subscription ID; pass --subscription-id"
[[ -n "$TENANT_ID" ]] || die "Could not determine Azure tenant ID; pass --tenant-id"

# Step 3: Ensure shared Azure Resource Group and hardened versioned Terraform state Storage Account.
info "Ensuring Azure resource group ${RESOURCE_GROUP} and hardened state storage account ${STORAGE_ACCOUNT}"
if [[ "$DRY_RUN" == "true" ]]; then
  info "[dry-run] ensure resource group ${RESOURCE_GROUP} in ${LOCATION}"
  info "[dry-run] ensure storage account ${STORAGE_ACCOUNT} (shared-key disabled, blob versioning + soft delete enabled)"
  STORAGE_ACCOUNT_ID="/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${RESOURCE_GROUP}/providers/Microsoft.Storage/storageAccounts/${STORAGE_ACCOUNT}"
else
  az group create --name "$RESOURCE_GROUP" --location "$LOCATION" --subscription "$SUBSCRIPTION_ID" --output none
  if az storage account show --name "$STORAGE_ACCOUNT" --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" >/dev/null 2>&1; then
    az storage account update \
      --name "$STORAGE_ACCOUNT" \
      --resource-group "$RESOURCE_GROUP" \
      --subscription "$SUBSCRIPTION_ID" \
      --allow-shared-key-access false \
      --allow-blob-public-access false \
      --min-tls-version TLS1_2 \
      --https-only true \
      --output none
  else
    az storage account create \
      --name "$STORAGE_ACCOUNT" \
      --resource-group "$RESOURCE_GROUP" \
      --subscription "$SUBSCRIPTION_ID" \
      --location "$LOCATION" \
      --sku Standard_LRS \
      --kind StorageV2 \
      --allow-shared-key-access false \
      --allow-blob-public-access false \
      --min-tls-version TLS1_2 \
      --https-only true \
      --output none
  fi
  az storage account blob-service-properties update \
    --account-name "$STORAGE_ACCOUNT" \
    --resource-group "$RESOURCE_GROUP" \
    --subscription "$SUBSCRIPTION_ID" \
    --enable-versioning true \
    --enable-delete-retention true \
    --delete-retention-days 30 \
    --enable-container-delete-retention true \
    --container-delete-retention-days 30 \
    --output none
  STORAGE_ACCOUNT_ID="$(az storage account show --name "$STORAGE_ACCOUNT" --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" --query id -o tsv)"
fi

ensure_identity() {
  local identity_name="$1"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '%s\t%s\t%s\n' "/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${RESOURCE_GROUP}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${identity_name}" "00000000-0000-0000-0000-000000000000" "00000000-0000-0000-0000-000000000001"
    return 0
  fi
  local id_json existing_owner
  if id_json="$(az identity show --name "$identity_name" --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" -o json 2>/dev/null)"; then
    existing_owner="$(printf '%s' "$id_json" | jq -r '.tags["wyrd-repo-id"] // empty')"
    if [[ "$existing_owner" != "$REPO_ID" ]]; then
      die "Managed identity ${identity_name} already exists with wyrd-repo-id='${existing_owner:-<unset>}' (expected ${REPO_ID}); refusing to overwrite another repository's identity."
    fi
  else
    id_json="$(az identity create --name "$identity_name" --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" --location "$LOCATION" --tags "wyrd-repo-id=${REPO_ID}" "wyrd-repo=${REPO}" -o json)"
  fi
  printf '%s' "$id_json" | jq -r '[.id, .clientId, .principalId] | @tsv'
}

put_flexible_fic() {
  local identity_id="$1"
  local fic_name="$2"
  local expression="$3"
  local payload
  payload="$(jq -nc --arg expr "$expression" '{
    properties: {
      issuer: "https://token.actions.githubusercontent.com",
      audiences: ["api://AzureADTokenExchange"],
      claimsMatchingExpression: {
        value: $expr,
        languageVersion: 1
      }
    }
  }')"
  if [[ "$DRY_RUN" == "true" ]]; then
    info "[dry-run] PUT Flexible FIC ${fic_name} on ${identity_id}: ${expression}"
    return 0
  fi
  az rest \
    --method PUT \
    --url "https://management.azure.com${identity_id}/federatedIdentityCredentials/${fic_name}?api-version=2025-01-31-preview" \
    --body "$payload" \
    --output none
}

ensure_key_vault() {
  local kv_name="$1"
  local principal_id="$2"
  if [[ "$DRY_RUN" == "true" ]]; then
    info "[dry-run] ensure Key Vault ${kv_name} (RBAC enabled, Key Vault Secrets User -> ${principal_id})"
    printf 'https://%s.vault.azure.net/\n' "$kv_name"
    return 0
  fi
  local kv_json kv_id kv_uri existing_owner
  if az keyvault show --name "$kv_name" --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" >/dev/null 2>&1; then
    kv_json="$(az keyvault show --name "$kv_name" --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" -o json)"
    existing_owner="$(printf '%s' "$kv_json" | jq -r '.tags["wyrd-repo-id"] // empty')"
    if [[ "$existing_owner" != "$REPO_ID" ]]; then
      die "Key Vault ${kv_name} already exists with wyrd-repo-id='${existing_owner:-<unset>}' (expected ${REPO_ID}); refusing to grant access to another repository's vault."
    fi
  else
    kv_json="$(az keyvault create --name "$kv_name" --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" --location "$LOCATION" --enable-rbac-authorization true --tags "wyrd-repo-id=${REPO_ID}" "wyrd-repo=${REPO}" -o json)"
  fi
  kv_id="$(printf '%s' "$kv_json" | jq -r '.id')"
  kv_uri="$(printf '%s' "$kv_json" | jq -r '.properties.vaultUri')"
  az role assignment create \
    --assignee-object-id "$principal_id" \
    --assignee-principal-type ServicePrincipal \
    --role "Key Vault Secrets User" \
    --scope "$kv_id" \
    --output none
  printf '%s\n' "$kv_uri"
}

seed_empty_state_if_absent() {
  local container="$1"
  if [[ "$DRY_RUN" == "true" ]]; then
    info "[dry-run] ensure container ${container} (owned by repo_id=${REPO_ID}) and seed empty v4 terraform.tfstate if absent"
    return 0
  fi
  local container_exists meta_json existing_owner
  container_exists="$(az storage container exists \
    --account-name "$STORAGE_ACCOUNT" \
    --name "$container" \
    --auth-mode login \
    --query exists -o tsv)"
  if [[ "$container_exists" != "true" ]]; then
    az storage container create \
      --account-name "$STORAGE_ACCOUNT" \
      --name "$container" \
      --fail-on-exist \
      --metadata "wyrd_repo_id=${REPO_ID}" "wyrd_repo=${REPO}" \
      --auth-mode login \
      --output none
  fi
  # Always verify container ownership metadata after create-or-exists BEFORE
  # seeding state or returning to grant Azure Blob RBAC, closing any race where
  # a concurrent onboarding created the container first.
  meta_json="$(az storage container metadata show \
    --account-name "$STORAGE_ACCOUNT" \
    --name "$container" \
    --auth-mode login \
    -o json)"
  existing_owner="$(printf '%s' "$meta_json" | jq -r '.wyrd_repo_id // empty')"
  if [[ "$existing_owner" != "$REPO_ID" ]]; then
    die "State container ${container} is owned by wyrd_repo_id='${existing_owner:-<unset>}' (expected ${REPO_ID}); refusing to seed state or grant Blob RBAC."
  fi

  local exists
  exists="$(az storage blob exists \
    --account-name "$STORAGE_ACCOUNT" \
    --container-name "$container" \
    --name "terraform.tfstate" \
    --auth-mode login \
    --query exists -o tsv)"

  if [[ "$exists" != "true" ]]; then
    local seed_file lineage
    seed_file="$(mktemp)"
    lineage="$(python3 -c 'import uuid; print(uuid.uuid4())')"
    jq -nc --arg lineage "$lineage" '{version: 4, serial: 0, lineage: $lineage, outputs: {}, resources: [], check_results: null}' > "$seed_file"
    info "Seeding initial empty Terraform v4 state in container ${container}"
    az storage blob upload \
      --account-name "$STORAGE_ACCOUNT" \
      --container-name "$container" \
      --name "terraform.tfstate" \
      --file "$seed_file" \
      --auth-mode login \
      --if-none-match "*" \
      --content-type "application/json" \
      --output none
    rm -f "$seed_file"
  fi
}

# Step 4: Provision read-only terraform-plan identity, Flexible FIC, and dedicated plan Key Vault.
PLAN_IDENTITY_NAME="$(identity_name_for plan)"
info "Provisioning read-only plan identity ${PLAN_IDENTITY_NAME}"
IFS=$'\t' read -r PLAN_ID PLAN_CLIENT_ID PLAN_PRINCIPAL_ID < <(ensure_identity "$PLAN_IDENTITY_NAME")

if [[ "$USE_ENVIRONMENTS" == "true" ]]; then
  PLAN_SUB_CONTEXT="${SUB_CLAIM_PREFIX}:environment:terraform-plan"
else
  PLAN_SUB_CONTEXT="${SUB_CLAIM_PREFIX}:ref:refs/heads/${DEFAULT_BRANCH}"
fi
PLAN_FIC_EXPR="claims['repository_id'] eq '${REPO_ID}' and claims['sub'] eq '${PLAN_SUB_CONTEXT}' and claims['job_workflow_ref'] eq '${REPO}/.github/workflows/terraform-plan-exec.yml@refs/heads/${DEFAULT_BRANCH}'"
put_flexible_fic "$PLAN_ID" "github-terraform-plan" "$PLAN_FIC_EXPR"

PLAN_KV_NAME="$(kv_name_for plan plan)"
PLAN_KV_URI="$(ensure_key_vault "$PLAN_KV_NAME" "$PLAN_PRINCIPAL_ID")"

if [[ "$USE_ENVIRONMENTS" == "true" ]]; then
  set_env_variable "terraform-plan" "AZURE_TENANT_ID" "$TENANT_ID"
  set_env_variable "terraform-plan" "AZURE_CLIENT_ID" "$PLAN_CLIENT_ID"
  set_env_variable "terraform-plan" "AZURE_SUBSCRIPTION_ID" "$SUBSCRIPTION_ID"
  set_env_variable "terraform-plan" "AZURE_KEY_VAULT_URL" "$PLAN_KV_URI"
  set_env_variable "terraform-plan" "TERRAFORM_STATE_RESOURCE_GROUP" "$RESOURCE_GROUP"
  set_env_variable "terraform-plan" "TERRAFORM_STATE_STORAGE_ACCOUNT" "$STORAGE_ACCOUNT"
  if [[ -n "$CLOUDFLARE_ACCOUNT_ID" ]]; then
    set_env_variable "terraform-plan" "CLOUDFLARE_ACCOUNT_ID" "$CLOUDFLARE_ACCOUNT_ID"
  fi
else
  set_repo_variable "AZURE_TENANT_ID" "$TENANT_ID"
  set_repo_variable "AZURE_SUBSCRIPTION_ID" "$SUBSCRIPTION_ID"
  set_repo_variable "TERRAFORM_STATE_RESOURCE_GROUP" "$RESOURCE_GROUP"
  set_repo_variable "TERRAFORM_STATE_STORAGE_ACCOUNT" "$STORAGE_ACCOUNT"
  if [[ -n "$CLOUDFLARE_ACCOUNT_ID" ]]; then
    set_repo_variable "CLOUDFLARE_ACCOUNT_ID" "$CLOUDFLARE_ACCOUNT_ID"
  fi
  set_repo_variable "TERRAFORM_PLAN_AZURE_CLIENT_ID" "$PLAN_CLIENT_ID"
  set_repo_variable "TERRAFORM_PLAN_KEY_VAULT_URL" "$PLAN_KV_URI"
fi

# Step 5: Provision per-environment state containers (seeded v4 state), apply identities,
# container-scoped RBAC, per-environment write Key Vaults, and non-secret GitHub variables.
for env_name in "${ENVIRONMENTS[@]}"; do
  container="${STATE_CONTAINER_PREFIX}-${env_name}"
  container_scope="${STORAGE_ACCOUNT_ID}/blobServices/default/containers/${container}"
  seed_empty_state_if_absent "$container"

  env_identity_name="$(identity_name_for "$env_name")"
  info "Provisioning apply identity ${env_identity_name} for environment ${env_name}"
  IFS=$'\t' read -r env_id env_client_id env_principal_id < <(ensure_identity "$env_identity_name")

  if [[ "$USE_ENVIRONMENTS" == "true" ]]; then
    env_sub_context="${SUB_CLAIM_PREFIX}:environment:terraform-${env_name}"
  else
    env_sub_context="${SUB_CLAIM_PREFIX}:ref:refs/heads/${DEFAULT_BRANCH}"
  fi
  env_fic_expr="claims['repository_id'] eq '${REPO_ID}' and claims['sub'] eq '${env_sub_context}' and claims['job_workflow_ref'] eq '${REPO}/.github/workflows/terraform-apply-${env_name}.yml@refs/heads/${DEFAULT_BRANCH}'"
  put_flexible_fic "$env_id" "github-terraform-apply-${env_name}" "$env_fic_expr"

  if [[ "$DRY_RUN" == "true" ]]; then
    info "[dry-run] assign Storage Blob Data Reader on ${container_scope} -> ${PLAN_PRINCIPAL_ID}"
    info "[dry-run] assign Storage Blob Data Contributor on ${container_scope} -> ${env_principal_id}"
  else
    az role assignment create \
      --assignee-object-id "$PLAN_PRINCIPAL_ID" \
      --assignee-principal-type ServicePrincipal \
      --role "Storage Blob Data Reader" \
      --scope "$container_scope" \
      --output none
    az role assignment create \
      --assignee-object-id "$env_principal_id" \
      --assignee-principal-type ServicePrincipal \
      --role "Storage Blob Data Contributor" \
      --scope "$container_scope" \
      --output none
  fi

  env_kv_name="$(kv_name_for apply "$env_name")"
  env_kv_uri="$(ensure_key_vault "$env_kv_name" "$env_principal_id")"

  if [[ "$USE_ENVIRONMENTS" == "true" ]]; then
    set_env_variable "terraform-${env_name}" "AZURE_TENANT_ID" "$TENANT_ID"
    set_env_variable "terraform-${env_name}" "AZURE_CLIENT_ID" "$env_client_id"
    set_env_variable "terraform-${env_name}" "AZURE_SUBSCRIPTION_ID" "$SUBSCRIPTION_ID"
    set_env_variable "terraform-${env_name}" "AZURE_KEY_VAULT_URL" "$env_kv_uri"
    set_env_variable "terraform-${env_name}" "TERRAFORM_STATE_RESOURCE_GROUP" "$RESOURCE_GROUP"
    set_env_variable "terraform-${env_name}" "TERRAFORM_STATE_STORAGE_ACCOUNT" "$STORAGE_ACCOUNT"
    if [[ -n "$CLOUDFLARE_ACCOUNT_ID" ]]; then
      set_env_variable "terraform-${env_name}" "CLOUDFLARE_ACCOUNT_ID" "$CLOUDFLARE_ACCOUNT_ID"
    fi
  else
    var_key="$(env_var_key "$env_name")"
    set_repo_variable "TERRAFORM_${var_key}_AZURE_CLIENT_ID" "$env_client_id"
    set_repo_variable "TERRAFORM_${var_key}_KEY_VAULT_URL" "$env_kv_uri"
  fi
done

info "Bootstrap complete for ${REPO}"
printf '  Plan Key Vault (%s): populate read-only secret cloudflare-terraform-plan-token (managed by Elegua)\n' "$PLAN_KV_URI"
for env_name in "${ENVIRONMENTS[@]}"; do
  printf '  Apply Key Vault (%s): populate write-scoped secret cloudflare-terraform-apply-token (managed by Elegua)\n' "$(kv_name_for apply "$env_name")"
done
