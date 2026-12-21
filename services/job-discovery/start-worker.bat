@echo off
rem OfferPath Job Discovery worker / scheduler (independent service).
setlocal
pushd "%~dp0" || exit /b 1
set "py=python"
if exist "..\..\.venv\Scripts\python.exe" set "py=..\..\.venv\Scripts\python.exe"
"%py%" -m job_discovery.worker
set "code=%errorlevel%"
popd
exit /b %code%
