@echo off
rem Sign in, sign out or switch the Google account that the Antigravity CLI (agy) uses on this computer, which is the
rem account the bridge's Gemini works with: the session belongs to the computer, so nothing else has to change.
rem English by default; Spanish when the Windows regional format is a Spanish one (es-*). Force a language with the
rem environment variable BRIDGE_LANG=en or BRIDGE_LANG=es. Options are read with set /p, not choice, because choice's
rem keys follow the Windows language. No "!" in the messages: delayed expansion would eat it.
rem Stored as UTF-8 without BOM and with CRLF (.gitattributes). cmd decodes each line with the active code page when it
rem runs it, so the messages are loaded under UTF-8 (65001) and the original code page comes back right after: the
rem console shows them fine either way, and with 65001 active set /p reads nothing from redirected input. Every other
rem line of this file is ASCII. chcp gets <nul because it swallows redirected input.
setlocal EnableExtensions EnableDelayedExpansion
set "CP="
for /f "tokens=2 delims=:." %%c in ('chcp ^<nul') do set /a "CP=%%c" 2>nul
chcp 65001 <nul >nul

set "UI=%BRIDGE_LANG%"
if not defined UI for /f "tokens=3" %%L in ('reg query "HKCU\Control Panel\International" /v LocaleName 2^>nul ^| find /i "LocaleName"') do set "UI=%%L"
if /i "!UI:~0,2!"=="es" (call :lang_es) else (call :lang_en)
if defined CP chcp !CP! <nul >nul

set "AGY=%LOCALAPPDATA%\agy\bin\agy.exe"
if exist "%AGY%" goto MENU
where agy >nul 2>&1 && (set "AGY=agy" & goto MENU)
echo(!M_NOAGY!
pause
exit /b 1

:MENU
call :current
echo.
echo  !M_TITLE!
echo  ------------------------------
echo  !M_NOW! !ACCOUNT!
echo.
echo   1  !M_OPT1!
echo   2  !M_OPT2!
echo   3  !M_OPT3!
echo   4  !M_OPT4!
echo   5  !M_OPT5!
echo   0  !M_OPT0!
echo.
set "OP="
set /p "OP=!M_ASK! "
rem Enter alone (or input that has run out) exits: otherwise the menu would loop forever.
if not defined OP exit /b 0
if "!OP!"=="1" goto SWITCH
if "!OP!"=="2" goto LOGIN
if "!OP!"=="3" goto LOGOUT
if "!OP!"=="4" goto SHOW
if "!OP!"=="5" goto LOGIN_LINK
if "!OP!"=="0" exit /b 0
echo(!M_BAD!
goto MENU

:SWITCH
call :busy || goto MENU
"%AGY%" logout <nul
echo.
echo(!M_OTHER!
"%AGY%" login
goto AFTER_LOGIN

:LOGIN
call :busy || goto MENU
echo.
echo(!M_BROWSER!
"%AGY%" login
goto AFTER_LOGIN

:LOGIN_LINK
call :busy || goto MENU
echo.
echo(!M_LINK!
"%AGY%" login --no-browser

:AFTER_LOGIN
if errorlevel 1 (
  echo.
  echo(!M_FAIL!
  goto MENU
)
call :current
echo.
echo(!M_DONE! !ACCOUNT!
goto MENU

:LOGOUT
call :busy || goto MENU
"%AGY%" logout <nul
echo.
echo(!M_OUT!
goto MENU

:SHOW
echo.
"%AGY%" login --status <nul
echo.
echo(!M_QUOTA!
"%AGY%" usage <nul
goto MENU

rem ---------------------------------------------------------------- subroutines

rem ACCOUNT = the signed-in account (agy prints "Signed in as <email> (Google OAuth)."), or "none".
:current
set "ACCOUNT="
set "STATUS_FILE=%TEMP%\gemini-account-%RANDOM%.txt"
"%AGY%" login --status <nul >"%STATUS_FILE%" 2>nul
if errorlevel 1 (
  set "ACCOUNT=!M_NONE!"
) else (
  for /f "usebackq tokens=1-4" %%a in ("%STATUS_FILE%") do if /i "%%a %%b %%c"=="Signed in as" set "ACCOUNT=%%d"
  if not defined ACCOUNT for /f "usebackq delims=" %%a in ("%STATUS_FILE%") do if not defined ACCOUNT set "ACCOUNT=%%a"
)
del "%STATUS_FILE%" >nul 2>&1
exit /b 0

rem Exit code 1 if agy is running (Gemini may be in the middle of a task) and the user does not want to go on.
:busy
tasklist /fi "imagename eq agy.exe" /nh <nul 2>nul | find /i "agy.exe" >nul
if errorlevel 1 exit /b 0
echo.
echo(!M_BUSY1!
echo(!M_BUSY2!
set "YN="
set /p "YN=!M_CONFIRM! "
if /i "!YN!"=="y" exit /b 0
if /i "!YN!"=="s" exit /b 0
exit /b 1

:lang_en
set "M_NOAGY=agy (the Antigravity CLI) was not found on this computer. Install it with setup.cmd from the bridge."
set "M_TITLE=Gemini account (agy)"
set "M_NOW=Current account:"
set "M_NONE=none (signed out)"
set "M_OPT1=Switch account (signs out and opens the browser to choose another)"
set "M_OPT2=Sign in"
set "M_OPT3=Sign out"
set "M_OPT4=Show the account and the remaining quota"
set "M_OPT5=Sign in with a link (open it in the browser or profile you choose)"
set "M_OPT0=Exit (or Enter alone)"
set "M_ASK=Choose an option and press Enter:"
set "M_BAD=That option does not exist."
set "M_BROWSER=The browser opens to choose the Google account."
set "M_OTHER=In the browser, if the previous account shows up, choose "Use another account"."
set "M_LINK=agy prints a link: open it in the browser or profile of the account you want, then paste the code here."
set "M_FAIL=Sign-in did not finish. Try again."
set "M_DONE=Done. Gemini now works with:"
set "M_OUT=Signed out. Gemini cannot work until you sign in again."
set "M_BUSY1=agy is running on this computer: Gemini may be working on a task."
set "M_BUSY2=Changing the account now would cut it off."
set "M_CONFIRM=Continue anyway? (y/n):"
set "M_QUOTA=Remaining quota:"
exit /b 0

:lang_es
set "M_NOAGY=No encuentro agy (Antigravity CLI) en este equipo. Instálalo con setup.cmd del puente."
set "M_TITLE=Cuenta de Gemini (agy)"
set "M_NOW=Cuenta actual:"
set "M_NONE=ninguna (sesión cerrada)"
set "M_OPT1=Cambiar de cuenta (cierra la sesión y abre el navegador para elegir otra)"
set "M_OPT2=Iniciar sesión"
set "M_OPT3=Cerrar sesión"
set "M_OPT4=Ver la cuenta y la cuota que queda"
set "M_OPT5=Iniciar sesión con un enlace (lo abres en el navegador o perfil que elijas)"
set "M_OPT0=Salir (o Enter sin nada)"
set "M_ASK=Elige una opción y aprieta Enter:"
set "M_BAD=Esa opción no existe."
set "M_BROWSER=Se abre el navegador para elegir la cuenta de Google."
set "M_OTHER=En el navegador, si aparece la cuenta anterior, elige «Usar otra cuenta»."
set "M_LINK=agy muestra un enlace: ábrelo en el navegador o perfil de la cuenta que quieras y pega aquí el código."
set "M_FAIL=El inicio de sesión no terminó bien. Vuelve a intentarlo."
set "M_DONE=Listo. Gemini trabaja con:"
set "M_OUT=Sesión cerrada. Gemini no podrá trabajar hasta que inicies sesión de nuevo."
set "M_BUSY1=agy está corriendo en este equipo: puede que Gemini esté trabajando en una tarea."
set "M_BUSY2=Cambiar la cuenta ahora la cortaría."
set "M_CONFIRM=¿Seguir de todos modos? (s/n):"
set "M_QUOTA=Cuota que queda:"
exit /b 0
