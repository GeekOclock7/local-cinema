@echo off
setlocal EnableExtensions
rem ============================================================
rem  Cine Local - DEMARRER.bat  (replaces the old launcher.bat)
rem  Starts EVERYTHING in order :
rem    [1/5] Proton VPN (client if missing, then tunnel wait
rem          via vpn-check.ps1 - poll 5 s, max 90 s)
rem    [2/5] qBittorrent (WebUI 8081) - only if tunnel OK
rem    [3/5] FlareSolverr (8191) - Cloudflare challenge for Jackett
rem    [4/5] Jackett (API 9117)
rem    [5/5] app server.js (hidden window + redirected logs)
rem  ARRETER.bat = full shutdown (data\scripts\stop-all.ps1)
rem ============================================================
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"

title Cine Local - DEMARRER
echo.
echo  ================================================
echo    CINE LOCAL - START
echo  ================================================
echo.

rem --- [1/5] VPN : Proton VPN client -------------------------
echo [1/5] VPN Proton
tasklist /FI "IMAGENAME eq ProtonVPN.Client.exe" /NH 2>nul | find /i "ProtonVPN.Client.exe" >nul
if not errorlevel 1 goto :vpn_wait

echo        client not found - resolving path...
set "VPNEXE="
for /f "usebackq delims=" %%p in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\data\scripts\proton-client-path.ps1"`) do set "VPNEXE=%%p"
if not defined VPNEXE goto :vpn_nopath
start "" "%VPNEXE%"
echo        launched : %VPNEXE%
echo        waiting for client startup...
ping -n 6 127.0.0.1 >nul
goto :vpn_wait

:vpn_nopath
echo        WARNING : Proton VPN client not found in
echo        C:\Program Files\Proton\VPN - continuing
echo        without it, server.js VPN guard will
echo        protect the torrent adds.
goto :vpn_ko

rem --- tunnel wait : poll vpn-check.ps1 / 5 s / max 90 s
:vpn_wait
echo        waiting for VPN tunnel - max 90 s...
set /a VPNTRY=0

:vpn_poll
set /a VPNTRY+=1
set "VPNCHECK="
set "VSTATE="
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\data\scripts\vpn-check.ps1" -Root "%ROOT%" > "%TEMP%\nl-vpnchk.txt" 2>nul
if exist "%TEMP%\nl-vpnchk.txt" set /p VPNCHECK=<"%TEMP%\nl-vpnchk.txt"
del "%TEMP%\nl-vpnchk.txt" >nul 2>nul
if not defined VPNCHECK set "VPNCHECK=ko|no output from vpn-check.ps1"
for /f "tokens=1,* delims=|" %%a in ("%VPNCHECK%") do set "VSTATE=%%a"
if /i "%VSTATE%"=="ok" goto :vpn_up
if /i "%VSTATE%"=="skip" goto :vpn_up
if %VPNTRY% geq 18 goto :vpn_ko
echo        attempt %VPNTRY%/18 - tunnel not ready yet...
ping -n 6 127.0.0.1 >nul
goto :vpn_poll

:vpn_up
for /f "tokens=1,* delims=|" %%a in ("%VPNCHECK%") do set "VNOTE=%%b"
echo        VPN OK - %VNOTE%
goto :engines

:vpn_ko
echo.
echo        ------------------------------------------------
echo        WARNING : VPN tunnel not confirmed
echo.
echo        The Proton client may still be connecting.
echo        server.js VPN guard will refuse torrent adds
echo        until the egress IP is a Proton one - nothing
echo        broken, we will retry.
echo.
echo        ------------------------------------------------
choice /c YN /n /m "        Continue anyway? [Y/N] "
if errorlevel 2 goto :end
goto :engines

rem --- [2/5] qBittorrent -------------------------------------
:engines
echo.
echo [2/5] qBittorrent
tasklist /FI "IMAGENAME eq qbittorrent.exe" /NH 2>nul | find /i "qbittorrent.exe" >nul
if errorlevel 1 goto :qb_start
echo        already running
goto :qb_done
:qb_start
start "qbittorrent" "%ROOT%\engines\qbittorrent\qbittorrent.exe" --profile="%ROOT%\data\config\qbittorrent" --webui-port=8081 --no-splash --confirm-legal-notice
echo        launched - WebUI : http://localhost:8081
:qb_done

rem --- [3/5] FlareSolverr (Cloudflare challenge) -------------
echo.
echo [3/5] FlareSolverr
tasklist /FI "IMAGENAME eq flaresolverr.exe" /NH 2>nul | find /i "flaresolverr.exe" >nul
if errorlevel 1 goto :fs_start
echo        already running
goto :fs_done
:fs_start
start "flaresolverr" "%ROOT%\engines\tools\flaresolverr\flaresolverr.exe"
echo        launched - API : http://127.0.0.1:8191
rem M.6 : wait for the 8191 bind (Chrome cold start ~65 s) - max ~320 s
rem --max-time 5 is mandatory : without it, a hung curl (bound but
rem no response) blocks the bat forever - fs_timeout never reached
set /a FSTRY=0
:fs_wait
set /a FSTRY+=1
if %FSTRY% gtr 40 goto :fs_timeout
ping -n 4 127.0.0.1 >nul
curl.exe -s --max-time 5 -o nul -w "%%{http_code}" http://127.0.0.1:8191 2>nul | find "200" >nul
if not errorlevel 1 goto :fs_done
goto :fs_wait
:fs_timeout
echo        warning : API 8191 not answering after ~320 s (continuing)
goto :fs_done

:fs_done

rem --- [4/5] Jackett -----------------------------------------
echo.
echo [4/5] Jackett
tasklist /FI "IMAGENAME eq JackettConsole.exe" /NH 2>nul | find /i "JackettConsole.exe" >nul
if errorlevel 1 goto :jk_start
echo        already running
goto :jk_done
:jk_start
start "jackett" "%ROOT%\engines\jackett\JackettConsole.exe" -d "%ROOT%\data\config\jackett" -p 9117 --NoRestart
echo        launched - API : http://127.0.0.1:9117
:jk_done

rem --- [5/5] App server.js (hidden window + logs) ------------
echo.
echo [5/5] App server.js
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8090 -State Listen -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }" >nul 2>nul
if errorlevel 1 goto :app_done
if not exist "%ROOT%\app\server.js" goto :app_done
powershell -NoProfile -Command "Start-Process -FilePath '%ROOT%\engines\node\node.exe' -ArgumentList '\"%ROOT%\app\server.js\"' -WorkingDirectory '%ROOT%\app' -WindowStyle Hidden -RedirectStandardOutput '%ROOT%\app\server.log' -RedirectStandardError '%ROOT%\app\server.err.log'"
echo        launched - hidden window, logs : app\server.log
rem wait for health check - max ~15 s
set /a APPTRY=0
:app_wait
set /a APPTRY+=1
if %APPTRY% gtr 6 goto :app_done
ping -n 3 127.0.0.1 >nul
curl.exe -s --max-time 5 -o nul -w "%%{http_code}" http://127.0.0.1:8090/api/health 2>nul | find "200" >nul
if not errorlevel 1 goto :app_done
goto :app_wait
:app_done

rem --- recap : the URLs --------------------------------------
set "LANIP="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "$a = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '169.254*' -and $_.IPAddress -ne '127.0.0.1' -and $_.InterfaceAlias -notmatch 'Proton|Loopback' } | Sort-Object InterfaceMetric | Select-Object -First 1; if ($a) { $a.IPAddress }"`) do set "LANIP=%%i"
echo.
echo  ================================================
echo   LET'S GO
echo.
echo    App  this PC      : http://localhost:8090
if defined LANIP echo    App  other PCs   : http://%LANIP%:8090
echo    qBittorrent       : http://localhost:8081
echo.
echo    Full shutdown     : ARRETER.bat
echo  ================================================
echo.
pause

:end
endlocal