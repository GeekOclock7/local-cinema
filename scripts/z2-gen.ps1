$ErrorActionPreference = "Continue"
# Z.2 : objective comparison of HDR tone-maps on a synthetic source.
# 1) source : testsrc2 4K30 -> zscale transfer=smpte2084 -> bt2020/pq tags -> HEVC 10-bit mkv
# 2) SDR variants : hable / mobius / reinhard (essentials, server chain) + lp-bt2390 (full)
#    NVENC p5/ll/vbr 25M encoding (same as project D and the server TC)
# 3) signalstats parse -> comparison table
$D = "$env:TEMP\z2"
New-Item -ItemType Directory -Force -Path $D | Out-Null
$ffe = "D:\Netflix local\engines\tools\ffmpeg\ffmpeg.exe"
$fff = "D:\Netflix local\engines\ffmpeg-full\bin\ffmpeg.exe"
$prog = "$D\z2-progress.txt"
$enc = '-c:v h264_nvenc -preset p5 -tune ll -rc vbr -b:v 25M -maxrate 38M -bufsize 50M -pix_fmt nv12 -g 48 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -an -y -f mp4'

Set-Content $prog "Z2-START $(Get-Date -Format HH:mm:ss)"

# 1) synthetic HDR source (hevc_nvenc 10-bit : libx265 rejects -colorspace bt2020nc in the chain -> exit -22)
#    zscale : testsrc2 has NO color tag -> explicit input/output hints (otherwise code 3074 no path)
$sw = [Diagnostics.Stopwatch]::StartNew()
$zsrc = "zscale=transferin=bt709:primariesin=bt709:matrixin=bt709:transfer=smpte2084:primaries=bt2020:matrix=bt2020nc"
$cmd = "`"$fff`" -hide_banner -loglevel error -f lavfi -i `"testsrc2=size=3840x2160:rate=30:duration=30`" -vf `"$zsrc,format=yuv420p10le`" -color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc -c:v hevc_nvenc -preset p5 -tune ll -rc vbr -b:v 40M -maxrate 60M -bufsize 80M -pix_fmt p010le -g 48 -an -y `"$D\z2-src.mkv`" 2> `"$D\z2-src.err.txt`""
cmd /c $cmd
$mb = if (Test-Path "$D\z2-src.mkv") { [math]::Round((Get-Item "$D\z2-src.mkv").Length/1MB,1) } else { 0 }
Add-Content $prog "SRC exit=$LASTEXITCODE ${mb}MB t=$([math]::Round($sw.Elapsed.TotalSeconds))s $(Get-Date -Format HH:mm:ss)"

# 2) tone-map variants
$jobs = @(
  @{ out = "z2-hable.mp4";     ffe = $ffe; vf = "zscale=transfer=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:p=bt709:r=tv,format=yuv420p" },
  @{ out = "z2-mobius.mp4";    ffe = $ffe; vf = "zscale=transfer=linear:npl=100,format=gbrpf32le,tonemap=tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:p=bt709:r=tv,format=yuv420p" },
  @{ out = "z2-reinhard.mp4";  ffe = $ffe; vf = "zscale=transfer=linear:npl=100,format=gbrpf32le,tonemap=tonemap=reinhard:desat=0,zscale=t=bt709:m=bt709:p=bt709:r=tv,format=yuv420p" },
  @{ out = "z2-lp-bt2390.mp4"; ffe = $fff; vf = "libplacebo=tonemapping=bt.2390,format=yuv420p" }
)
foreach ($j in $jobs) {
  $out = "$D\$($j.out)"
  $err = "$D\gen-$($j.out).err.txt"
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $cmd = "`"$($j.ffe)`" -hide_banner -loglevel error -i `"$D\z2-src.mkv`" -map 0:v:0 -vf `"$($j.vf)`" $enc `"$out`" 2> `"$err`""
  cmd /c $cmd
  $code = $LASTEXITCODE
  $mb = if (Test-Path $out) { [math]::Round((Get-Item $out).Length/1MB,1) } else { 0 }
  Add-Content $prog "$($j.out) exit=$code ${mb}MB t=$([math]::Round($sw.Elapsed.TotalSeconds))s $(Get-Date -Format HH:mm:ss)"
}

# 3) signalstats parse -> table
Add-Content $prog "PARSE $(Get-Date -Format HH:mm:ss)"
& "D:\Netflix local\engines\node\node.exe" "$env:TEMP\z2-parse.js" 2> "$D\z2-parse-err.txt" | Out-File "$D\z2-table.txt" -Encoding utf8
Add-Content $prog "Z2-DONE $(Get-Date -Format HH:mm:ss)"