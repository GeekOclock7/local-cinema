# ============================================================
#  Cine Local - FIX-NETWORK (delegated by FIX-NETWORK.bat, elevated)
#  Scenario N : leftovers of the Proton VPN kill-switch (VPN off
#  or client crashed) -> internet dead outside LAN :
#    (1) NRPT rule {.} -> 10.2.0.1 : all DNS killed
#    (2) WFP block filter : TCP/UDP WAN rejected with WSAEACCES
#        (signature : ping 10.2.0.1 OK but 1.1.1.1 "General
#        failure" + curl exit 7 in ~1 ms = local rejection)
#  Sequence (validated incident 12/12 + project N) :
#    state before -> stop client -> purge NRPT -> DNS cache
#    -> restart Dnscache/BFE -> restart Proton services
#    -> relaunch client -> tests after -> verdict
#  After repair, the client is launched but DISCONNECTED : click
#  "Connect" in the Proton GUI (no auto-reconnect after service
#  restart - validated 12/12).
#  Log : data\scripts\fix-network.log (overwritten each run)
# ============================================================
param([Parameter(Mandatory = $true)][string]$Root)

# --- auto-elevation if launched outside FIX-NETWORK.bat ------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Root', "`"$Root`""
  Write-Host "Repair in the admin window opened (log : data\scripts\fix-network.log)."
  Read-Host "Press Enter to close"
  exit
}

$log = Join-Path $Root "data\scripts\fix-network.log"
function L($t) { "$(Get-Date -Format 'HH:mm:ss')  $t" | Out-File $log -Append -Encoding utf8; Write-Output $t }

# ping 2x ; OK if at least one TTL= line (FR/EN locale)
function Log-Ping([string]$target) {
  L "--- ping $target ---"
  $ok = $false
  foreach ($line in (ping.exe -n 2 -w 1500 $target 2>&1)) {
    $s = "$line".Trim()
    if ($s) { L "  $s" }
    if ($s -match 'TTL=') { $ok = $true }
  }
  L "  => $(if ($ok) { 'OK' } else { 'KO' })"
  return $ok
}

"=== fix-network $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Out-File $log -Encoding utf8

# ============================================================
L "--- STATE BEFORE ---"
$procs = @(Get-Process -Name "ProtonVPN.Client", "ProtonVPN.NrptWatchdog" -ErrorAction SilentlyContinue)
if ($procs.Count) { foreach ($p in $procs) { L "  proc $($p.Name) PID $($p.Id)" } }
else { L "  proc : no Proton client running" }
foreach ($svc in @("ProtonVPN WireGuard", "ProtonVPN Service")) {
  $s = Get-Service $svc -ErrorAction SilentlyContinue
  L "  svc '$svc' = $(if ($s) { $s.Status } else { 'absent' })"
}
$nrpt = @(Get-DnsClientNrptRule -ErrorAction SilentlyContinue)
if ($nrpt.Count) {
  foreach ($r in $nrpt) { L "  NRPT '$($r.Name)'$(if ((($r | Out-String)) -match '10\.2\.0\.1') { ' -> 10.2.0.1' })" }
} else { L "  NRPT : no rule" }
Log-Ping "10.2.0.1" | Out-Null
Log-Ping "1.1.1.1" | Out-Null

# ============================================================
L ""
L "--- REPAIR ---"

# [1/6] stop the client (the NRPT watchdog would recreate the rule during the purge)
L "[1/6] stop Proton client"
$kill = @(Get-Process -Name "ProtonVPN.Client", "ProtonVPN.NrptWatchdog" -ErrorAction SilentlyContinue)
if ($kill.Count) {
  $kill | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  L "  stopped (PID $(($kill | ForEach-Object { $_.Id }) -join ', '))"
} else { L "  already stopped" }

# [2/6] NRPT purge : rules containing 10.2.0.1 (the rule name is
#        a GUID that changes with the Proton version -> detection by content)
L "[2/6] NRPT purge"
$removed = 0
foreach ($r in @(Get-DnsClientNrptRule -ErrorAction SilentlyContinue)) {
  if ($r.Name -eq '.' -or (($r | Out-String)) -match '10\.2\.0\.1') {
    try {
      Remove-DnsClientNrptRule -Name $r.Name -Force -ErrorAction Stop
      L "  rule '$($r.Name)' removed"
      $removed++
    } catch { L "  rule '$($r.Name)' : KO - $($_.Exception.Message)" }
  }
}
# safety net : DnsPolicyConfig registry keys containing 10.2.0.1
# (if the cmdlet missed one ; variable GUID -> dynamic enumeration)
$cfgRoot = "HKLM:\SYSTEM\CurrentControlSet\Services\Dnscache\Parameters\DnsPolicyConfig"
foreach ($k in @(Get-ChildItem $cfgRoot -ErrorAction SilentlyContinue)) {
  if (((Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue) | Out-String) -match '10\.2\.0\.1') {
    try { Remove-Item $k.PSPath -Force -ErrorAction Stop; L "  registry key '$($k.PSChildName)' removed"; $removed++ }
    catch { L "  registry key '$($k.PSChildName)' : KO - $($_.Exception.Message)" }
  }
}
if ($removed -eq 0) { L "  no Proton NRPT rule found" }

# [3/6] DNS cache flush
L "[3/6] DNS cache flush"
try { Clear-DnsClientCache -ErrorAction Stop; L "  OK" } catch { L "  KO - $($_.Exception.Message)" }

# [4/6] restart Dnscache + BFE (BFE = WFP engine : filter reload)
L "[4/6] restart Dnscache + BFE"
foreach ($svc in @("Dnscache", "BFE")) {
  try { Restart-Service $svc -Force -ErrorAction Stop; L "  '$svc' : OK" }
  catch { L "  '$svc' : KO - $($_.Exception.Message)" }
}
Start-Sleep -Seconds 3

# [5/6] restart Proton services (resynchronizes WFP - validated 12/12)
L "[5/6] restart Proton services"
foreach ($svc in @("ProtonVPN WireGuard", "ProtonVPN Service")) {
  if (-not (Get-Service $svc -ErrorAction SilentlyContinue)) { L "  '$svc' : absent"; continue }
  try { Restart-Service $svc -Force -ErrorAction Stop; L "  '$svc' : OK" }
  catch { L "  '$svc' : KO - $($_.Exception.Message)" }
}
Start-Sleep -Seconds 5

# [6/6] relaunch the client (stays disconnected : click Connect in the GUI)
L "[6/6] relaunch Proton client"
$exe = & (Join-Path $Root "data\scripts\proton-client-path.ps1")
if ($exe) {
  Start-Process $exe
  L "  launched : $exe"
  L "  => click CONNECT in the Proton GUI (no auto-reconnect)"
} else {
  L "  client not found in C:\Program Files\Proton\VPN - launch it manually"
}
Start-Sleep -Seconds 8

# ============================================================
L ""
L "--- AFTER ---"
$gw = Log-Ping "10.2.0.1"
$wan = Log-Ping "1.1.1.1"
$ext = $null
try { $ext = (Invoke-RestMethod "http://ip-api.com/json/" -TimeoutSec 8).ip } catch { }
if ($ext) { L "  Egress IP : $ext" } else { L "  Egress IP : unreachable" }
L "  NRPT : $(@(Get-DnsClientNrptRule -ErrorAction SilentlyContinue).Count) rule(s) remaining"

L ""
L "--- VERDICT ---"
if ($wan) {
  if ($gw) { L "  internet OK + Proton tunnel active (IP $ext) - FULL REPAIR" }
  elseif ($ext) { L "  internet OK (IP $ext), tunnel not active yet - click CONNECT in the Proton GUI" }
  else { L "  internet OK (pings), IP check unreachable - click CONNECT in the Proton GUI" }
} else {
  L "  internet STILL KO after purge :"
  L "    1. client launched ? click CONNECT in the Proton GUI"
  L "    2. otherwise : reboot (fallback validated in project N)"
  L "    3. still KO after reboot : re-read this log (NRPT rules, services)"
}
L "=== end $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ==="