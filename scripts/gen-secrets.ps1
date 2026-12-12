# Generates local secret files for docker-compose.prod.yml (Windows PowerShell). Never commit secrets/.
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path secrets | Out-Null
function New-Secret([int]$bytes = 32) { $b = New-Object byte[] $bytes; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); return [Convert]::ToBase64String($b).TrimEnd('=').Replace('+','-').Replace('/','_') }
foreach ($name in "db_password","app_db_password","analytics_db_password","jwt_access_secret","jwt_refresh_secret","webhook_secret_simpay","internal_service_token","backup_key") {
  $path = "secrets/$name.txt"
  if (-not (Test-Path $path)) { [IO.File]::WriteAllText((Join-Path (Get-Location) $path), (New-Secret 48)); Write-Host "created $path" } else { Write-Host "kept existing $path" }
}
