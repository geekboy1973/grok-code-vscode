# Creates GitHub repo geekboy1973/grok-code-vscode and pushes this workspace.
# Safety: refuses any non-geekboy1973 / non-github.com remote. Never touches Bitbucket/work.

$ErrorActionPreference = "Stop"
$RepoOwner = "geekboy1973"
$RepoName  = "grok-code-vscode"
$RepoFull  = "$RepoOwner/$RepoName"
$ExpectedHttps = "https://github.com/$RepoFull.git"
$ExpectedSsh   = "git@github.com:$RepoFull.git"
$Root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $Root "package.json"))) {
  $Root = (Get-Location).Path
}
Set-Location $Root

function Assert-PersonalRemote([string]$Url) {
  $u = $Url.TrimEnd('/')
  $ok = ($u -eq $ExpectedHttps) -or ($u -eq $ExpectedSsh) -or
        ($u -eq "https://github.com/$RepoFull") -or
        ($u -match "^https://github\.com/$RepoOwner/$RepoName(\.git)?$") -or
        ($u -match "^git@github\.com:$RepoOwner/$RepoName(\.git)?$")
  if (-not $ok) {
    throw "Refusing remote URL (must be geekboy1973 on GitHub only): $Url"
  }
  if ($u -match "bitbucket|bepoz|chris_bepoz") {
    throw "Refusing work/Bitbucket remote: $Url"
  }
}

Write-Host "==> Checking tools..."
git --version | Out-Host
gh --version | Out-Host

Write-Host "==> Checking GitHub auth (must be $RepoOwner)..."
gh auth status 2>&1 | Out-Host
$authUser = (gh api user --jq .login 2>$null)
if (-not $authUser) {
  throw "gh is not authenticated. Run: gh auth login"
}
if ($authUser -ne $RepoOwner) {
  throw "gh is logged in as '$authUser', not '$RepoOwner'. Aborting to avoid work account mix-up."
}
Write-Host "    Authenticated as $authUser (OK)"

$exists = $false
gh repo view $RepoFull 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) { $exists = $true }

if (-not $exists) {
  Write-Host "==> Creating private repo $RepoFull ..."
  gh repo create $RepoFull --private --description "Unofficial VS Code UI for Grok Build (ACP)"
} else {
  Write-Host "==> Repo already exists: https://github.com/$RepoFull"
}

if (-not (Test-Path .git)) {
  Write-Host "==> git init"
  git init
}

# Ensure origin points only at personal GitHub
$hasOrigin = $false
git remote get-url origin 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) { $hasOrigin = $true }

if ($hasOrigin) {
  $current = (git remote get-url origin).Trim()
  Write-Host "==> Existing origin: $current"
  Assert-PersonalRemote $current
} else {
  Write-Host "==> Adding origin $ExpectedHttps"
  git remote add origin $ExpectedHttps
}

Assert-PersonalRemote (git remote get-url origin)

Write-Host "==> Staging (respects .gitignore)..."
git add -A
git status --short | Out-Host

$hasHead = $false
git rev-parse --verify HEAD 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) { $hasHead = $true }

if (-not $hasHead) {
  Write-Host "==> Initial commit"
  git commit -m "Initial commit: grok-code-vscode"
} else {
  $pending = git status --porcelain
  if ($pending) {
    Write-Host "==> Committing pending changes"
    git commit -m "Sync workspace to GitHub"
  } else {
    Write-Host "==> Working tree clean; nothing new to commit"
  }
}

git branch -M main

Write-Host "==> Final remote check before push:"
git remote -v | Out-Host
Assert-PersonalRemote (git remote get-url origin)

Write-Host "==> Pushing main -> origin (geekboy1973 only)..."
git push -u origin main

Write-Host ""
Write-Host "Done."
Write-Host "Repo: https://github.com/$RepoFull"
Write-Host "Clone: $ExpectedHttps"
