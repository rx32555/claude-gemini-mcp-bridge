@echo off
rem Windows launcher for the setup wizard: double-click it or run it from a terminal.
rem If Node.js is missing it offers to install the LTS version with winget (the official Windows package manager).
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required and was not found.
  where winget >nul 2>nul
  if errorlevel 1 (
    echo Install it from https://nodejs.org and run this file again.
    pause
    exit /b 1
  )
  choice /m "Install Node.js LTS now with winget"
  if errorlevel 2 (
    echo Install it from https://nodejs.org and run this file again.
    pause
    exit /b 1
  )
  winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements
  echo.
  echo Node.js was installed. Close this window and run setup.cmd again so the new PATH is picked up.
  pause
  exit /b 0
)
node "%~dp0setup.mjs" %*
echo.
pause
