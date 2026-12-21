@echo off
rem OfferPath Job Discovery API (independent service). Uses OfferPath's .venv when present.
setlocal
pushd "%~dp0" || exit /b 1
set "py=python"
if exist "..\..\.venv\Scripts\python.exe" set "py=..\..\.venv\Scripts\python.exe"
"%py%" -m job_discovery.api
set "code=%errorlevel%"
popd
exit /b %code%
