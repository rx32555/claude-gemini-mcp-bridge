@echo off
rem Windows launcher to update the bridge: double-click it or run it from a terminal.
rem Runs `node setup.mjs --update` (passing any extra arguments) and waits 60 s before closing the window.
setlocal
call :check_node
if not errorlevel 1 goto run

echo Node.js 22 or newer is required and was not found.
echo Install Node.js 22 or newer from https://nodejs.org and run this file again.
timeout /t 60
exit /b 1

:run
node "%~dp0setup.mjs" --update %*
set "EC=%ERRORLEVEL%"
echo.
timeout /t 60
exit /b %EC%

:check_node
where node >nul 2>nul || exit /b 1
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" || exit /b 1
exit /b 0
