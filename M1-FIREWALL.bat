@echo off
setlocal
:: ============================================================
::  M.1 - Cine Local firewall (auto-elevated) + Defender readout
::  Double-click -> UAC (Yes) -> runs scripts\m1-fw.ps1 -> shows result
:: ============================================================

:: Already admin? (net session succeeds only as admin)
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo  Relaunching as administrator... ^(UAC prompt : click Yes^)
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo  ============================================================
echo   M.1 FIREWALL - running as admin
echo  ============================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\m1-fw.ps1"

echo.
echo  ============================================================
echo   RESULT (%%TEMP%%\m1-fw-result.txt)
echo  ============================================================
echo.
type "%TEMP%\m1-fw-result.txt"

echo.
pause