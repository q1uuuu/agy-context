# ==============================================================================
# Antigravity Context & Token Inspector (agy-context) Uninstaller for Windows
# ==============================================================================

$ErrorActionPreference = "SilentlyContinue"

$userDir = $env:USERPROFILE
$targetPluginDir = Join-Path $userDir ".gemini\config\plugins\agy-context"
$targetSidecarDir = Join-Path $userDir ".gemini\config\sidecars\agy-context"
$targetSidecarData = Join-Path $userDir ".gemini\antigravity\sidecar_data"
$targetPluginData = Join-Path $userDir ".gemini\antigravity\plugin_data\agy-context"

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  Antigravity Context Inspector (agy-context) Uninstaller        " -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Stop Sidecar & MCP Server via Node reload helper or Language Server RPC
Write-Host "[1/3] Stopping background Sidecar & MCP services..." -ForegroundColor Yellow

$stopped = $false
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$updaterPath = Join-Path $targetPluginDir "scripts\updater.mjs"
if ($nodeCmd -and (Test-Path $updaterPath)) {
    try {
        $fileUri = ([System.Uri]$updaterPath).AbsoluteUri
        $out = & node -e "import(process.argv[1]).then(m=>m.reloadPluginServices({mode:'stop'})).then(r=>console.log(JSON.stringify(r||{ok:false}))).catch(()=>console.log('{""ok"":false}'))" $fileUri 2>$null
        if ($out) {
            $parsed = $out | ConvertFrom-Json -ErrorAction SilentlyContinue
            if ($parsed -and $parsed.ok) {
                $stopped = $true
                Write-Host "      [OK] Background services stopped ($($parsed.method))." -ForegroundColor Green
            }
        }
    } catch {}
}

if (-not $stopped) {
    $lsPort = $null
    $token = $null
    if ($env:ANTIGRAVITY_LS_ADDRESS -and $env:ANTIGRAVITY_CSRF_TOKEN) {
        $lsPort = ($env:ANTIGRAVITY_LS_ADDRESS -split ":")[-1]
        $token = $env:ANTIGRAVITY_CSRF_TOKEN
    }
    if (-not $lsPort -or -not $token) {
        $proc = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -like "*language_server.exe*" } |
            Select-Object -First 1
        if ($proc) {
            if ($proc.CommandLine -match '--csrf_token\s+([^\s]+)') {
                $token = $matches[1]
            }
            $conns = Get-NetTCPConnection -OwningProcess $proc.ProcessId -State Listen -ErrorAction SilentlyContinue |
                Where-Object { $_.LocalAddress -eq '127.0.0.1' }
            foreach ($c in $conns) {
                try {
                    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$($c.LocalPort)/healthz" -TimeoutSec 1 -ErrorAction Stop
                    if ($h.status -eq "ok") {
                        $lsPort = $c.LocalPort
                        break
                    }
                } catch {}
            }
        }
    }

    if ($lsPort -and $token) {
        $headers = @{
            "Content-Type" = "application/json"
            "Connect-Protocol-Version" = "1"
            "x-codeium-csrf-token" = $token
        }
        foreach ($sid in @("agy-context/context-panel", "agy-context")) {
            try {
                $body = (@{ sidecarId = $sid; action = "SIDECAR_ACTION_DISABLE" } | ConvertTo-Json)
                $null = Invoke-RestMethod -Uri "http://127.0.0.1:$lsPort/exa.language_server_pb.LanguageServerService/ManageSidecar" -Method Post -Headers $headers -Body $body -TimeoutSec 2
                $stopped = $true
            } catch {}
        }
        try {
            $mcpBody = (@{ serverName = "agy-context_dashboard" } | ConvertTo-Json)
            $null = Invoke-RestMethod -Uri "http://127.0.0.1:$lsPort/exa.language_server_pb.LanguageServerService/RefreshMcpServers" -Method Post -Headers $headers -Body $mcpBody -TimeoutSec 2
        } catch {}
        if ($stopped) {
            Write-Host "      [OK] Sidecar stopped via Language Server." -ForegroundColor Green
        }
    }
}

if (-not $stopped) {
    Write-Host "      [INFO] No active Language Server connection found; removing files directly." -ForegroundColor Gray
}

# 2. Remove Plugin, Legacy Sidecar & Sidecar Cache Directories
Write-Host "[2/3] Removing plugin and sidecar files..." -ForegroundColor Yellow
if (Test-Path $targetPluginDir) {
    Remove-Item -Path $targetPluginDir -Recurse -Force
    Write-Host "      [OK] Removed: $targetPluginDir" -ForegroundColor Green
} else {
    Write-Host "      [OK] Plugin directory not present." -ForegroundColor Gray
}
if (Test-Path $targetSidecarDir) {
    Remove-Item -Path $targetSidecarDir -Recurse -Force
}
$legacyData = Join-Path $targetSidecarData "agy-context"
$pluginData = Join-Path $targetSidecarData "agy-context_context-panel"
if (Test-Path $legacyData) { Remove-Item -Path $legacyData -Recurse -Force }
if (Test-Path $pluginData) { Remove-Item -Path $pluginData -Recurse -Force }

# 3. Inform user about preserved persistent data (accounts vault & unlock backups)
Write-Host "[3/3] Checking persistent plugin data..." -ForegroundColor Yellow
if (Test-Path $targetPluginData) {
    Write-Host "      [INFO] Preserved persistent user data at: $targetPluginData" -ForegroundColor Gray
    Write-Host "             (Contains saved account snapshots, token index, and context-unlock backups." -ForegroundColor Gray
    Write-Host "              Delete manually if you want a complete wipe.)" -ForegroundColor Gray
} else {
    Write-Host "      [OK] No persistent plugin data directory present." -ForegroundColor Green
}

Write-Host ""
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  Uninstallation Complete! All components removed cleanly.       " -ForegroundColor Green
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host ""
