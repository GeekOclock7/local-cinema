# M.1 - Cine Local firewall (elevated) + Defender exclusions readout
# Called by M1-FIREWALL.bat (auto-elevates) ; result : %TEMP%\m1-fw-result.txt
$ErrorActionPreference = 'Continue'
$log = Join-Path $env:TEMP 'm1-fw-result.txt'
function W($s) { Add-Content -LiteralPath $log -Value $s }

Set-Content -LiteralPath $log -Value "=== M.1 firewall + Defender - $(Get-Date -Format 'dd/MM/yyyy HH:mm:ss') ==="

W ""
W "--- [1] Defender : current exclusions (read-only, plan verdict = real-time scan is enough) ---"
try {
  $mp = Get-MpPreference
  W ("  ExclusionPath      : [" + ($mp.ExclusionPath -join ' | ') + "]")
  W ("  ExclusionExtension : [" + ($mp.ExclusionExtension -join ' | ') + "]")
  W ("  ExclusionProcess   : [" + ($mp.ExclusionProcess -join ' | ') + "]")
} catch { W ("  KO : " + $_.Exception.Message) }

W ""
W "--- [2] Removal of dead / legacy rules (idempotent) ---"
foreach ($rn in @("Cine Local 8090", "Netflix Local 8090", "Netflix Local - block LAN 8191", "Cine Local - block LAN 8191")) {
  $d = & netsh advfirewall firewall delete rule name="$rn" 2>&1
  $d | ForEach-Object { W ("  [$rn] " + $_) }
}

W ""
W "--- [3] Add block rule 'Cine Local - block LAN 8191' (TCP, profile any) ---"
$a = & netsh advfirewall firewall add rule name="Cine Local - block LAN 8191" dir=in action=block protocol=TCP localport=8191 profile=any 2>&1
$a | ForEach-Object { W ("  " + $_) }

W ""
W "--- [4] Verify block rule 8191 ---"
$v = & netsh advfirewall firewall show rule name="Cine Local - block LAN 8191" 2>&1
$v | ForEach-Object { W ("  " + $_) }

W ""
W "--- [5] Verify 'Cine Local 8090' (expected : no matching rule) ---"
$vd = & netsh advfirewall firewall show rule name="Cine Local 8090" 2>&1
$vd | ForEach-Object { W ("  " + $_) }

W ""
W "=== DONE ==="