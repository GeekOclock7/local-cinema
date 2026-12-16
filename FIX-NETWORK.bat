@echo off
setlocal EnableExtensions
rem ============================================================
rem  Cine Local - FIX-NETWORK.bat
rem  Repairs leftovers of the Proton VPN kill-switch (scenario N) :
rem  NRPT rule {.} -> 10.2.0.1 + WFP block filter (WAN rejected
rem  with WSAEACCES, LAN OK). Internet dead outside LAN after the
rem  VPN is off or the client crashes.
rem  Signature : ping 10.2.0.1 OK but ping 1.1.1.1 "General
rem  failure" + curl exit 7 in ~1 ms (instant local reject).
rem  Logic : data\scripts\fix-network.ps1 (admin required).
rem  Auto-elevation : one UAC click (NRPT purge + services).
rem  After : click CONNECT in the Proton GUI.
rem ============================================================

rem --- already admin? (Administrator role of the token, no
rem     dependency on the Server service) ---
powershell -NoProfile -Command "$p = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent(); if ($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 0 } else { exit 1 }" >nul 2>nul
if errorlevel 1 goto :needadmin
goto :run
:needadmin

echo.
echo  [Cine Local] FIX-NETWORK - admin rights required
echo  to purge NRPT + restart Proton services - click UAC...
echo.
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
exit /b

:run
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
title Cine Local - FIX-NETWORK
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\data\scripts\fix-network.ps1" -Root "%ROOT%"
echo.
pause
endlocal