@echo off
rem Windows launcher for the setup wizard: double-click it or run it from a terminal. Every question takes its default
rem after 10 s without an answer, so it can also run unattended; the window closes by itself 60 s after the end.
rem If Node.js 20+ is missing it offers to install the LTS version, with winget when available or otherwise straight
rem from nodejs.org (tools\install-windows.ps1, checksum verified), and then continues with setup.mjs, which installs or
rem checks everything else (git, the Antigravity CLI, npm packages).
setlocal
call :check_node
if not errorlevel 1 goto run

echo Node.js 20 or newer is required and was not found.
where winget >nul 2>nul
if errorlevel 1 goto direct
rem /c YN explicitly: choice's default keys follow the Windows language (S/N in Spanish), and /d Y would be invalid.
choice /c YN /t 10 /d Y /m "Install Node.js LTS now with winget (10 s: yes)"
if errorlevel 2 goto manual
winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
goto installed

:direct
choice /c YN /t 10 /d Y /m "Download Node.js LTS from nodejs.org (SHA-256 verified) and install it now (10 s: yes)"
if errorlevel 2 goto manual
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\install-windows.ps1" -What node

:installed
rem The installer does not refresh this window's PATH: add the default install folder for this run.
set "PATH=%ProgramFiles%\nodejs;%PATH%"
call :check_node
if errorlevel 1 (
  echo.
  echo Node.js could not be installed or this window cannot see it yet. Close it and run setup.cmd again,
  echo or install Node.js 20 or newer from https://nodejs.org.
  timeout /t 60
  exit /b 1
)

:run
node "%~dp0setup.mjs" %*
echo.
timeout /t 60
exit /b

:manual
echo Install Node.js 20 or newer from https://nodejs.org and run this file again.
timeout /t 60
exit /b 1

:check_node
where node >nul 2>nul || exit /b 1
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)" || exit /b 1
exit /b 0
