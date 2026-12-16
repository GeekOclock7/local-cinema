# ============================================================
#  Cine Local - VPN check for the launcher (I.4)
#  Mirror of protonVerdict() in app\server.js :
#    1. exact expected IP (VPN_IP)
#    2. list of Proton exit IPs (data\proton-exits.txt)
#    3. ASN via ip-api.com (regex /proton|as9009|m247/i)
#  Output (1 line, tokens separated by |) :
#    ok|<note>    -> Proton (continue)
#    skip|<note>  -> VPN_IP not set (check skipped)
#    ko|<note>    -> not Proton (warning + choice in the launcher)
#  IP check impossible : ok if VPN_STRICT=false (server.js
#  mirror : ok = proton || !strict), otherwise ko.
# ============================================================
param([Parameter(Mandatory = $true)][string]$Root)

$e = @{}
Get-Content (Join-Path $Root ".env") -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_ -match '^(VPN_IP|VPN_CHECK_URL|VPN_STRICT)=(.*)$') { $e[$matches[1]] = $matches[2].Trim() }
}

$ip = $e["VPN_IP"]
if (-not $ip) { Write-Output "skip|VPN_IP not set in .env - check skipped"; exit }

$ext = $null
try { $ext = (Invoke-RestMethod $e["VPN_CHECK_URL"] -TimeoutSec 10).ip } catch { }
if (-not $ext) {
  if ($e["VPN_STRICT"] -and $e["VPN_STRICT"].ToLower() -eq "false") {
    Write-Output "ok|IP check impossible (VPN_STRICT=false) - continuing"
  }
  else {
    Write-Output "ko|IP check impossible (VPN_CHECK_URL unreachable) - VPN down?"
  }
  exit
}

# 1. exact expected IP
if ($ext -eq $ip) { Write-Output "ok|egress IP = VPN_IP ($ip)"; exit }

# 2. Proton exit IP list
$exitsFile = Join-Path $Root "data\proton-exits.txt"
if (Test-Path $exitsFile) {
  $list = @(Get-Content $exitsFile | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if ($list -contains $ext) { Write-Output "ok|Proton exit IP (list, $($list.Count) IPs)"; exit }
}

# 3. ASN (ip-api.com, same regex as server.js ; M247/AS9009 counts)
try {
  $j = Invoke-RestMethod ("http://ip-api.com/json/{0}?fields=status,country,isp,org,as,query" -f $ext) -TimeoutSec 8
  $blob = "$($j.as) $($j.org) $($j.isp)"
  if ($blob -match "proton|as9009|m247") { Write-Output "ok|Proton IP (rotation tolerated, ASN)"; exit }
}
catch { }

Write-Output "ko|egress IP $ext not Proton (VPN down?)"