@echo off
rem One-command entry point on Windows:  run --input <folder> --output <folder>
set "DIR=%~dp0"
if not exist "%DIR%node_modules" (
  pushd "%DIR%"
  call npm install --omit=dev --no-audit --no-fund --silent
  popd
)
node "%DIR%bin\run.js" %*
