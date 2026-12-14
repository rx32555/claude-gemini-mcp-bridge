@echo off
rem Windows launcher for the setup wizard: double-click it or run it from a terminal.
rem If Node.js 20+ is missing it offers to install the LTS version, with winget when available or otherwise straight
rem from nodejs.org (tools\install-windows.ps1, checksum verified), and then continues with setup.mjs, which installs or
rem checks everything else (git, the Antigravity CLI, npm packages).
setlocal
call :check_node
if not errorlevel 1 goto run

echo Node.js 20 or newer is required and was not found.
where winget >nul 2>nul
if errorlevel 1 goto direct
choice /m "Install Node.js LTS now with winget"
if errorlevel 2 goto manual
winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
goto installed

:direct
choice /m "Download Node.js LTS from nodejs.org (SHA-256 verified) and install it now"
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
  pause
  exit /b 1
)

:run
node "%~dp0setup.mjs" %*
echo.
pause
exit /b

:manual
echo Install Node.js 20 or newer from https://nodejs.org and run this file again.
pause
exit /b 1

:check_node
where node >nul 2>nul || exit /b 1
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)" || exit /b 1
exit /b 0
