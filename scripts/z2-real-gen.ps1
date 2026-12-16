param(
  [Parameter(Mandatory = $true)][string]$Ss,          # segment start, e.g. "01:20:00"
  [int]$T = 30,                                        # segment duration (s)
  [string]$File = "D:\Netflix local\data\downloads\Interstellar.2014.2160p.AV1.HDR10.OPUS.5.1-UH.mkv"
)
$ErrorActionPreference = "Continue"
# Z.2 real (bonus lot 2) : mobius vs hable vs reinhard vs lp-bt2390 on the REAL HDR10 source.
# Source : Interstellar.2014.2160p.AV1.HDR10.OPUS.5.1-UH.mkv (AV1 Main10 4K, bt2020/PQ) - already 100 % on disk.
# Differences vs z2-gen.ps1 (synthetic) :
#   - no intermediate source : the mkv is read directly, -ss/-t segment (one less AV1 pass, 0 added loss)
#   - explicit input hints (transferin/primariesin/matrixin) : the AV1 stream does not
#     always carry a color_trc readable by ffprobe -> without hints, zscale/libplacebo see
#     an unknown transfer and the tonemap does not run at all.
#   - no scale : native 4K measurement (the server TC scales to 1440p, the tonemap chain is identical)
# Software AV1 4K decode : count ~4-6 min per pass. Run AFTER the V.5 A/B (shared CPU/disk).
$D = "$env:TEMP\z2r"
New-Item -ItemType Directory -Force -Path $D | Out-Null
$ffe = "D:\Netflix local\engines\tools\ffmpeg\ffmpeg.exe"
$fff = "D:\Netflix local\engines\ffmpeg-full\bin\ffmpeg.exe"
$prog = "$D\z2r-progress.txt"
$enc = '-c:v h264_nvenc -preset p5 -tune ll -rc vbr -b:v 25M -maxrate 38M -bufsize 50M -pix_fmt nv12 -g 48 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -an -y -f mp4'
# input hints : the AV1 stream does not always carry a readable color_trc -> otherwise unknown
# transfer and the tonemap does not run. The hints mirror the stream's real tags exactly.
$hints = "transferin=smpte2084:primariesin=bt2020:matrixin=bt2020nc"
$seek = @("-hide_banner", "-loglevel", "error", "-ss", $Ss, "-i", "`"$File`"", "-map", "0:v:0", "-t", "$T")

Set-Content $prog "Z2R-START $(Get-Date -Format HH:mm:ss) ss=$Ss t=$T src=$File"

# 1) tone-map variants (server chain, no scale)
$jobs = @(
  @{ out = "z2r-hable.mp4";    ffe = $ffe; vf = "zscale=$($hints):transfer=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:p=bt709:r=tv,format=yuv420p" },
  @{ out = "z2r-mobius.mp4";   ffe = $ffe; vf = "zscale=$($hints):transfer=linear:npl=100,format=gbrpf32le,tonemap=tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:p=bt709:r=tv,format=yuv420p" },
  @{ out = "z2r-reinhard.mp4"; ffe = $ffe; vf = "zscale=$($hints):transfer=linear:npl=100,format=gbrpf32le,tonemap=tonemap=reinhard:desat=0,zscale=t=bt709:m=bt709:p=bt709:r=tv,format=yuv420p" },
  @{ out = "z2r-lp-bt2390.mp4"; ffe = $fff; vf = "zscale=$($hints):transfer=smpte2084:primaries=bt2020:matrix=bt2020nc,format=yuv420p10le,libplacebo=tonemapping=bt.2390,format=yuv420p" }
)
foreach ($j in $jobs) {
  $out = "$D\$($j.out)"
  $err = "$D\gen-$($j.out).err.txt"
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $cmd = "`"$($j.ffe)`" $($seek -join ' ') -vf `"$($j.vf)`" $enc `"$out`" 2> `"$err`""
  cmd /c $cmd
  $code = $LASTEXITCODE
  $mb = if (Test-Path $out) { [math]::Round((Get-Item $out).Length/1MB,1) } else { 0 }
  Add-Content $prog "$($j.out) exit=$code ${mb}MB t=$([math]::Round($sw.Elapsed.TotalSeconds))s $(Get-Date -Format HH:mm:ss)"
  if ($code -ne 0) { Add-Content $prog ("  stderr: " + ((Get-Content $err -Raw) -replace "\s+", " ").Substring(0, [Math]::Min(400, ((Get-Content $err -Raw) -replace "\s+", " ").Length))) }
}

# 2) PQ source measurement (reference) + parse -> table
Add-Content $prog "PARSE $(Get-Date -Format HH:mm:ss)"
& "D:\Netflix local\engines\node\node.exe" "$env:TEMP\z2r-parse.js" $Ss $T 2> "$D\z2r-parse-err.txt" | Out-File "$D\z2r-table.txt" -Encoding utf8
Add-Content $prog "Z2R-DONE $(Get-Date -Format HH:mm:ss)"