$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$npmCache = Join-Path $projectRoot '.npm-cache'
$npmTemp = Join-Path $projectRoot '.npm-temp'

New-Item -ItemType Directory -Force -Path $npmCache, $npmTemp | Out-Null
$env:npm_config_cache = $npmCache
$env:TEMP = $npmTemp
$env:TMP = $npmTemp

Push-Location $projectRoot
try {
    npm ci
    if ($LASTEXITCODE -ne 0) {
        throw "npm ci failed with exit code $LASTEXITCODE"
    }
}
finally {
    Pop-Location
}
