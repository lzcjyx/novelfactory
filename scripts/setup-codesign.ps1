param(
  [string]$Subject = 'CN=AI Novel Factory Dev Signing, O=AI Novel Factory, C=CN',
  [int]$ValidYears = 3,
  [string]$OutDir = (Join-Path $PSScriptRoot '..\certs'),
  [switch]$TrustCurrentUser,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

$resolvedOutDir = [System.IO.Path]::GetFullPath($OutDir)
if (-not (Test-Path $resolvedOutDir)) {
  New-Item -ItemType Directory -Path $resolvedOutDir -Force | Out-Null
}

$pfxPath = Join-Path $resolvedOutDir 'dev-codesign.pfx'
$cerPath = Join-Path $resolvedOutDir 'dev-codesign.cer'
$envPath = Join-Path $resolvedOutDir 'signing.local.env'

if ((Test-Path $pfxPath) -and -not $Force) {
  Write-Host "Existing dev certificate found: $pfxPath"
  Write-Host "Pass -Force to regenerate."
  exit 0
}

# Generate a cryptographically strong random password (never committed to git)
$bytes = New-Object byte[] 24
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$passwordPlain = [Convert]::ToBase64String($bytes)
$securePassword = ConvertTo-SecureString -String $passwordPlain -AsPlainText -Force

$cert = New-SelfSignedCertificate `
  -Type CodeSigningCert `
  -CertStoreLocation 'Cert:\CurrentUser\My' `
  -Subject $Subject `
  -KeyExportPolicy Exportable `
  -KeyLength 2048 `
  -HashAlgorithm SHA256 `
  -NotAfter (Get-Date).AddYears($ValidYears)

Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $securePassword -Force | Out-Null
Export-Certificate -Cert $cert -FilePath $cerPath -Force | Out-Null

# Store local env file (gitignored via certs/ and .env.signing*)
$envLines = @(
  "WIN_CSC_LINK=$pfxPath",
  "WIN_CSC_KEY_PASSWORD=$passwordPlain"
)
Set-Content -Path $envPath -Value $envLines -Encoding UTF8

if ($TrustCurrentUser) {
  $rootStore = New-Object System.Security.Cryptography.X509Certificates.X509Store('Root', 'CurrentUser')
  $rootStore.Open('ReadWrite')
  $rootStore.Add($cert)
  $rootStore.Close()

  $pubStore = New-Object System.Security.Cryptography.X509Certificates.X509Store('TrustedPublisher', 'CurrentUser')
  $pubStore.Open('ReadWrite')
  $pubStore.Add($cert)
  $pubStore.Close()
  Write-Host "Trusted certificate in CurrentUser\\Root and CurrentUser\\TrustedPublisher."
}

Write-Host "Created self-signed code signing certificate:"
Write-Host "  Thumbprint : $($cert.Thumbprint)"
Write-Host "  Subject    : $($cert.Subject)"
Write-Host "  NotAfter   : $($cert.NotAfter.ToString('yyyy-MM-dd'))"
Write-Host "  PFX        : $pfxPath (gitignored)"
Write-Host "  CER        : $cerPath (gitignored)"
Write-Host "  Local Env  : $envPath (gitignored; password omitted from console output)"
Write-Host ""
Write-Host "NOTE: Self-signed certs are for local/internal testing only and will NOT remove Windows SmartScreen warnings for external users."
Write-Host "To trust on this machine: run this script with -TrustCurrentUser or import dev-codesign.cer into Current User -> Trusted Root & Trusted Publishers."
Write-Host "To use a commercial OV/EV .pfx instead: set WIN_CSC_LINK and WIN_CSC_KEY_PASSWORD in your environment before running npm run dist:win:signed."
