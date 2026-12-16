# ============================================================
#  Cine Local - STOP everything (delegated by ARRETER.bat, elevated)
#  Order : ffmpeg -> app 8090 -> qBittorrent -> Jackett
#          -> FlareSolverr -> Proton VPN client -> Proton services
#  - ffmpeg first : it holds the handles on the download files
#    (and the pipe:1 of the transcode)
#  - the VPN client is killed before the services so it does
#    not restart them (NRPT watchdog included)
#  - services in StartType Manual : the client will restart
#    them alone on the next DEMARRER.bat
# ============================================================
param([Parameter(Mandatory = $true)][string]$Root)

function Stop-ByNames([string[]]$Names, [string]$Label) {
  $found = @()
  foreach ($n in $Names) { $found += @(Get-Process -Name $n -ErrorAction SilentlyContinue) }
  if ($found.Count -gt 0) {
    $ids = ($found | ForEach-Object { $_.Id }) -join ", "
    $found | Stop-Process -Force -ErrorAction SilentlyContinue
    Write-Output ("  {0,-22}: stopped (PID {1})" -f $Label, $ids)
  } else {
    Write-Output ("  {0,-22}: already stopped" -f $Label)
  }
}

Write-Output "[Cine Local] STOP - full shutdown"
Write-Output ""

# 1. ffmpeg / ffprobe (hold the download handles)
Stop-ByNames @("ffmpeg", "ffprobe") "ffmpeg"

# 2. App : node listening on 8090
$appPids = @()
try {
  $appPids = @(Get-NetTCPConnection -LocalPort 8090 -State Listen -ErrorAction Stop |
    Select-Object -ExpandProperty OwningProcess -Unique)
} catch { $appPids = @() }
if ($appPids.Count -gt 0) {
  foreach ($p in $appPids) {
    Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
    Write-Output ("  {0,-22}: stopped (PID {1})" -f "app (node)", $p)
  }
} else {
  Write-Output ("  {0,-22}: already stopped" -f "app (node)")
}

# 3. qBittorrent
Stop-ByNames @("qbittorrent") "qBittorrent"

# 4. Jackett
Stop-ByNames @("JackettConsole") "Jackett"

# 4b. FlareSolverr (PyInstaller : main process + bundled headless
#     Chromium -> extra path-based sweep)
Stop-ByNames @("flaresolverr") "FlareSolverr"
$fsRoot = Join-Path $Root "engines\tools\flaresolverr"
$fsLeft = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($fsRoot, [StringComparison]::OrdinalIgnoreCase) })
if ($fsLeft.Count -gt 0) {
  $fsLeft | Stop-Process -Force -ErrorAction SilentlyContinue
  Write-Output ("  {0,-22}: children stopped (PID {1})" -f "FlareSolverr (rest)", (($fsLeft | ForEach-Object { $_.Id }) -join ", "))
}

# 5a. Watchdog FIRST : it is the one restarting the client
#     if it dies (otherwise : orphan client relaunched instantly)
Stop-ByNames @("ProtonVPN.NrptWatchdog") "Watchdog Proton"
# 5b. Then the client (before the services : the client must
#     not restart them)
Stop-ByNames @("ProtonVPN.Client") "Proton VPN client"

# 6. Proton services (admin) : WireGuard then Service.
#    StartType Manual preserved -> restarted by the client on the next DEMARRER.
foreach ($svc in @("ProtonVPN WireGuard", "ProtonVPN Service")) {
  $s = @(Get-Service | Where-Object { $_.Name -eq $svc -or $_.DisplayName -eq $svc }) | Select-Object -First 1
  if (-not $s) {
    Write-Output ("  {0,-22}: absent" -f $svc)
  } elseif ($s.Status -eq "Stopped") {
    Write-Output ("  {0,-22}: already stopped" -f $svc)
  } else {
    Stop-Service -InputObject $s -Force -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
      $s = @(Get-Service | Where-Object { $_.Name -eq $svc -or $_.DisplayName -eq $svc }) | Select-Object -First 1
      if (-not $s -or $s.Status -eq "Stopped") { break }
      Start-Sleep -Milliseconds 500
    }
    if ($s -and $s.Status -ne "Stopped") {
      Write-Output ("  {0,-22}: FAILED (still {1})" -f $svc, $s.Status)
    } else {
      Write-Output ("  {0,-22}: stopped" -f $svc)
    }
  }
}

# 7. Counter-check : any surviving Proton process ? (the
#    watchdog may restart the client right after the kill)
$left = @(Get-Process | Where-Object { $_.ProcessName -match 'Proton' })
if ($left.Count -gt 0) {
  Write-Output ("  Proton survivors : " + (($left | ForEach-Object { "$($_.ProcessName) ($($_.Id))" }) -join ', '))
}

Write-Output ""

# 8. Final check : is the tunnel really cut ? (I.4 mirror)
$chk = & (Join-Path $Root "data\scripts\vpn-check.ps1") -Root $Root 2>$null
if (-not $chk) { $chk = "ko|no output from vpn-check.ps1" }
$tok = [string[]]($chk -split '\|', 2)
Write-Output ("  VPN check : {0} - {1}" -f $tok[0], $tok[1])

Write-Output ""
Write-Output "Everything stopped : VPN disconnected, client closed."