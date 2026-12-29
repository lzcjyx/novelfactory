param(
  [string]$EnvFile = (Join-Path $PSScriptRoot '..\certs\signing.local.env'),
  [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$prevWinLink = $env:WIN_CSC_LINK
$prevWinPass = $env:WIN_CSC_KEY_PASSWORD
$prevCscLink = $env:CSC_LINK
$prevCscPass = $env:CSC_KEY_PASSWORD

function Read-LocalEnvFile([string]$Path) {
  $map = @{}
  foreach ($line in Get-Content -Path $Path -Encoding UTF8) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
    $idx = $trimmed.IndexOf('=')
    if ($idx -le 0) { continue }
    $k = $trimmed.Substring(0, $idx).Trim()
    $v = $trimmed.Substring($idx + 1).Trim()
    $map[$k] = $v
  }
  return $map
}

try {
  $hasExternalEnv = ([bool]$env:WIN_CSC_LINK) -or ([bool]$env:CSC_LINK)
  if (-not $hasExternalEnv) {
    $resolvedEnv = [System.IO.Path]::GetFullPath($EnvFile)
    if (-not (Test-Path $resolvedEnv)) {
      throw "No WIN_CSC_LINK/CSC_LINK env var found and missing $resolvedEnv. Run scripts/setup-codesign.ps1 first or provide commercial .pfx env vars."
    }
    $local = Read-LocalEnvFile $resolvedEnv
    if (-not $local.ContainsKey('WIN_CSC_LINK') -or -not (Test-Path $local['WIN_CSC_LINK'])) {
      throw "WIN_CSC_LINK in $resolvedEnv is missing or does not exist."
    }
    $env:WIN_CSC_LINK = $local['WIN_CSC_LINK']
    $env:WIN_CSC_KEY_PASSWORD = $local['WIN_CSC_KEY_PASSWORD']
    Write-Host "Using local dev signing cert: $($env:WIN_CSC_LINK)"
  } else {
    Write-Host "Using external signing certificate from environment variables."
  }

  Push-Location $repoRoot
  npm run dist:win
  if ($LASTEXITCODE -ne 0) {
    throw "npm run dist:win failed with exit code $LASTEXITCODE"
  }

  if (-not $SkipVerify) {
    $pkg = Get-Content (Join-Path $repoRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $version = $pkg.version
    $targets = Get-ChildItem -Path (Join-Path $repoRoot 'release') -File -Filter "*-$version-*.exe"
    if ($targets.Count -eq 0) {
      throw "No built .exe found for version $version in release/"
    }
    foreach ($file in $targets) {
      $sig = Get-AuthenticodeSignature -FilePath $file.FullName
      Write-Host ("{0} -> Status={1} Signer={2}" -f $file.Name, $sig.Status, $sig.SignerCertificate.Subject)
    }
  }
} finally {
  Pop-Location -ErrorAction SilentlyContinue
  $env:WIN_CSC_LINK = $prevWinLink
  $env:WIN_CSC_KEY_PASSWORD = $prevWinPass
  $env:CSC_LINK = $prevCscLink
  $env:CSC_KEY_PASSWORD = $prevCscPass
}
