@echo off
setlocal
cd /d "%~dp0"

echo.
echo   Serial Studio - local serial workspace
echo   Folder: %CD%
echo.

set "PY="
rem WindowsApps python.exe may be a Microsoft Store stub; where only checks
rem that the file exists, so try running each candidate to confirm it works.
for /f "delims=" %%P in ('where python 2^>nul') do (
  echo %%P | findstr /i /c:"\WindowsApps\" >nul
  if errorlevel 1 (
    "%%P" -c "import sys" >nul 2>nul
    if not errorlevel 1 (
      set "PY="%%P""
      goto run
    )
  )
)

py -3 -c "import sys" >nul 2>nul
if not errorlevel 1 (
  set "PY=py -3"
  goto run
)

:nopython
echo   [ERROR] Python 3 not found in PATH.
echo   Install Python 3.8+ from https://www.python.org/downloads/
echo   and tick "Add python.exe to PATH" during setup.
echo.
pause
goto :eof

:run
%PY% serve.py
if errorlevel 1 (
  echo.
  echo   Server exited with an error. See the message above.
  pause
)
