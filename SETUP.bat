@echo off
setlocal EnableExtensions
rem ============================================================
rem  Cine Local - SETUP.bat  (first run)
rem  Generates the qBittorrent credentials (WebUI + API key),
rem  the Jackett API key, patches .env, then offers :
rem    - the TMDB key (posters + synopses, optional)
rem    - the Proton VPN IP (anti-IP guard, optional)
rem  Zero npm : embedded node (engines\node) + custom scripts.
rem  Re-runnable at any time (regenerates the keys) ; if
rem  qBittorrent/Jackett are already running, do ARRETER.bat
rem  first, then DEMARRER.bat.
rem ============================================================
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"

title Cine Local - SETUP
cd /d "%ROOT%"
"%ROOT%\engines\node\node.exe" "%ROOT%\data\scripts\setup.js"
echo.
pause
endlocal