param([string]$File = "D:\Netflix local\data\downloads\Interstellar.2014.2160p.AV1.HDR10.OPUS.5.1-UH.mkv")
$ErrorActionPreference = "Continue"
# Z.2 real - step 0 : objective sampling of the movie.
# 8 evenly spaced points, 1 frame each, signalstats -> YAVG/SAT/YMAX.
# Goal : pick the most "representative" 30 s segment (neither pure black nor pure white)
# instead of guessing a moment in the movie. Software AV1 4K decode = ~30 s per point.
$ffe = "D:\Netflix local\engines\tools\ffmpeg\ffmpeg.exe"
$D = "$env:TEMP\z2r"
New-Item -ItemType Directory -Force -Path $D | Out-Null
$prog = "$D\z2r-probe.txt"
Set-Content $prog "PROBE-START $(Get-Date -Format HH:mm:ss) $File"

$points = @("00:10:00","00:30:00","00:50:00","01:10:00","01:30:00","01:50:00","02:10:00","02:30:00")
foreach ($ss in $points) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $err = & $ffe -hide_banner -ss $ss -i "$File" -map 0:v:0 -frames:v 1 `
    -vf "signalstats,metadata=print" -f null - 2>&1
  $txt = ($err | Out-String)
  $y  = [regex]::Match($txt, "signalstats\.YAVG=([-\d.]+)").Groups[1].Value
  $mn = [regex]::Match($txt, "signalstats\.YMIN=([-\d.]+)").Groups[1].Value
  $mx = [regex]::Match($txt, "signalstats\.YMAX=([-\d.]+)").Groups[1].Value
  $sa = [regex]::Match($txt, "signalstats\.SATAVG=([-\d.]+)").Groups[1].Value
  Add-Content $prog ("{0}  YAVG={1,-8} YMIN={2,-6} YMAX={3,-6} SAT={4,-8} t={5}s" -f $ss, $y, $mn, $mx, $sa, [math]::Round($sw.Elapsed.TotalSeconds))
  Write-Host ("{0}  YAVG={1} YMAX={2} SAT={3}" -f $ss, $y, $mx, $sa)
}
Add-Content $prog "PROBE-DONE $(Get-Date -Format HH:mm:ss)"