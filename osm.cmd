@echo off
setlocal
set "PATH=%~dp0.tools\bun-windows-x64;%~dp0.tools\node-v26.15.1-win-x64;%PATH%"
if "%~1"=="" (bun "%~dp0core\cmd\osm.ts" term) else (bun "%~dp0core\cmd\osm.ts" %*)
