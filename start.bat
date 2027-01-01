@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   LSPD Center - локальный сервер
echo   Откройте в браузере: http://localhost:8080
echo   (Ctrl+C - остановить)
echo ============================================
where py >nul 2>nul
if %errorlevel%==0 (
  py -m http.server 8080
) else (
  where python >nul 2>nul
  if %errorlevel%==0 (
    python -m http.server 8080
  ) else (
    npx --yes serve -l 8080 .
  )
)
pause
