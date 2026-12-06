@echo off
setlocal
title MyDvid Companion App - One-Click Setup

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

if %EXIT_CODE% NEQ 0 (
    echo.
    echo [ERROR] MyDvid Companion setup failed ^(exit code %EXIT_CODE%^).
    pause
    exit /b %EXIT_CODE%
)

pause
exit /b 0
