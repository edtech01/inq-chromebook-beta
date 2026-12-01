@echo off
cd /d "%~dp0"
set PORT=3336
set URL=http://localhost:%PORT%

echo Inquisitor address: %URL%

rem Don't launch a second server if one is already listening on this port -- Windows will
rem happily let two processes share a port, and then requests land on whichever one the OS
rem feels like that moment (some old code, some new). Just reuse it instead.
rem /c: keeps the space literal -- without it findstr treats the space as "or", matching ANY listening port.
netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul 2>&1
if %errorlevel%==0 (
    echo An Inquisitor server is already running on %URL% -- reusing it.
) else (
    start "Inquisitor Server" python serve.py %PORT%
    timeout /t 1 >nul
)
rem Computer Moderator, while testing: the app (served from localhost) talks to a local copy of the
rem question bank on port 8090 (see moderator.js). Start it too, if the bank folder is next door.
rem Skipped when it is already running or when there is no InqQuestionBank folder.
set BANKPORT=8090
if exist "%~dp0..\InqQuestionBank\public" (
    netstat -ano | findstr /r /c:":%BANKPORT% .*LISTENING" >nul 2>&1
    if errorlevel 1 (
        start "Question Bank (local test)" php -S 127.0.0.1:%BANKPORT% -t "%~dp0..\InqQuestionBank\public"
        echo Started the local question bank on port %BANKPORT%.
    ) else (
        echo The local question bank is already running on port %BANKPORT% -- reusing it.
    )
)

rem --app opens a borderless app window instead of a normal tab, matching how an installed
rem PWA looks/behaves on the Chromebook. It does NOT by itself make Chrome remember the HID
rem device permission across restarts -- that needs the one-time "Install Inquisitor..."
rem step from Chrome's address bar first. Once installed, --app here just reopens that same
rem installed app's window rather than launching a second, separate (uninstalled) instance.
start "" chrome --app="%URL%"

echo.
echo Inquisitor is running at %URL%
echo If Chrome didn't open on its own, paste that address into a Chrome tab.
echo Keep the "Inquisitor Server" window open while you use the app.
echo.
pause
