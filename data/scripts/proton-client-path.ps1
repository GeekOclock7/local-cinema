# ============================================================
#  Cine Local - Proton VPN client path (for DEMARRER.bat)
#  Resolves dynamically the latest version installed under
#  C:\Program Files\Proton\VPN\vX.Y.Z\ (survives updates)
#  Output : full path of ProtonVPN.Client.exe (or nothing)
# ============================================================
$dir = Get-ChildItem "C:\Program Files\Proton\VPN" -Directory -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match '^v\d' } |
  Sort-Object { try { [version]$_.Name.Substring(1) } catch { [version]"0.0" } } -Descending |
  Select-Object -First 1
if ($dir) {
  $exe = Join-Path $dir.FullName "ProtonVPN.Client.exe"
  if (Test-Path $exe) { Write-Output $exe }
}