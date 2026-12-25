param(
  [Parameter(Mandatory=$true)][string]$DatabaseUrl,
  [Parameter(Mandatory=$true)][string]$SupabaseUrl,
  [string]$OutputRoot = "$env:USERPROFILE\CountaDocs-Backups",
  [int]$RetentionDays = 30
)

$ErrorActionPreference = "Stop"
$SupabaseServiceRoleKeySecure = Read-Host "Supabase service-role key" -AsSecureString
$SupabaseServiceRoleKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
  [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SupabaseServiceRoleKeySecure)
)

$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$runRoot = Join-Path $OutputRoot $timestamp
$tempRoot = Join-Path $env:TEMP "countadocs-backup-$timestamp"
New-Item -ItemType Directory -Force -Path $runRoot | Out-Null
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

try {
  $dump = Join-Path $tempRoot "database.dump"
  & pg_dump --dbname="$DatabaseUrl" --format=custom --no-owner --file="$dump"
  if ($LASTEXITCODE -ne 0) { throw "pg_dump failed." }

  $SupabaseServiceRoleKey | node "$PSScriptRoot\download-supabase-storage.mjs" `
    --url "$SupabaseUrl" `
    --out (Join-Path $tempRoot "storage")
  $storageExitCode = $LASTEXITCODE
  if ($storageExitCode -ne 0) { throw "Supabase Storage download failed." }

  $sevenZip = @(
    "${env:ProgramFiles}\7-Zip\7z.exe",
    "${env:ProgramFiles(x86)}\7-Zip\7z.exe",
    "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\7zip.7zip_Microsoft.Winget.Source_*\7-Zip\7z.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $sevenZip) { throw "Install 7-Zip or add 7z.exe to PATH." }

  $archive = Join-Path $runRoot "countadocs-$timestamp.7z"
  & $sevenZip a -t7z -mhe=on "-p" "$archive" "$dump" (Join-Path $tempRoot "storage")
  if ($LASTEXITCODE -ne 0) { throw "Encrypted archive creation failed." }

  Get-ChildItem -Path $OutputRoot -Directory |
    Where-Object { $_.CreationTime -lt (Get-Date).AddDays(-$RetentionDays) } |
    Remove-Item -Recurse -Force

  Write-Host "Encrypted pull backup created: $archive"
}
finally {
  Remove-Item -Recurse -Force $tempRoot -ErrorAction SilentlyContinue
}
