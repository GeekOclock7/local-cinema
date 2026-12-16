@echo off
setlocal EnableExtensions
rem ============================================================
rem  Cine Local - ARRETER.bat
rem  Full shutdown : ffmpeg -> app -> qBittorrent -> Jackett
rem  -> Proton VPN client -> Proton services.
rem  Result : VPN disconnected, client closed, site unreachable
rem  - as if nothing had been started.
rem  Logic : data\scripts\stop-all.ps1
rem  Auto-elevation : one UAC click (stopping the Proton
rem  services via SCM -> admin required). The client will
rem  restart the services on its own at the next DEMARRER.bat
rem  (StartType Manual).
rem ============================================================

rem --- already admin? (Administrator role of the token, no
rem     dependency on the Server service) ---
powershell -NoProfile -Command "$p = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent(); if ($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 0 } else { exit 1 }" >nul 2>nul
if errorlevel 1 goto :needadmin
goto :run
:needadmin

echo.
echo  [Cine Local] ARRETER - admin rights required
echo  to stop the Proton VPN services - click UAC...
echo.
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
exit /b

:run
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
title Cine Local - ARRETER
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\data\scripts\stop-all.ps1" -Root "%ROOT%"
echo.
pause
endlocal