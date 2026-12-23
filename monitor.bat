@echo off
setlocal
pushd "%~dp0" || exit /b 1
set "OFFERPATH_PUBLIC_URL=https://app.offerpath.bid"
set "offerpath_python=python"
if exist ".venv\Scripts\python.exe" set "offerpath_python=.venv\Scripts\python.exe"
"%offerpath_python%" -m mailcheck.web.local_monitor --restart --foreground
set "result=%errorlevel%"
if not "%result%"=="0" pause
popd
exit /b %result%
