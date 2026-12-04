@echo off
chcp 65001 >nul
title Rem chat

rem Прокси DeepSeek больше не нужен: модель теперь живёт в облаке River.ai,
rem ключ и адрес берутся из .env (RIVER_API_KEY, RIVER_BASE_URL).

echo =========================
echo  Рэм: сервер :8790
echo =========================
start "Rem chat" cmd /k "cd /d %~dp0 && node server.js"

timeout /t 3 >nul
start http://localhost:8790
